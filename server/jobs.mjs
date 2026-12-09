import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { copyFile, link, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.mjs";
import { ConversionError, playsOnAppleDevices, probeMediaFile, reencodeToH264, supportsHdrToSdr } from "./ffmpeg.mjs";
import { HttpError } from "./http-error.mjs";
import { redactSensitiveInfo } from "./redact.mjs";
import {
    YtDlpError,
    buildDownloadArgs,
    describeErrorLines,
    fetchVideoInfo,
    findBestH264Height,
    isPlaylist,
    parseProgressLine,
    runYtDlp,
} from "./ytdlp.mjs";

const INFO_JSON_FILE = "info.json";
const OUTPUT_PATH_FILE = "output-path.txt";

const MAX_LOG_LINES = 300;
const MAX_LOG_LINE_LENGTH = 500;

/** How often (at most) progress updates are sent to the browser. */
const PROGRESS_UPDATE_INTERVAL_MS = 250;

/** An unfinished job nobody is watching is cancelled after this long, so abandoned tabs don't block the queue. */
const ABANDONED_JOB_TIMEOUT_MS = 2 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 30 * 1000;

/** Only log lines starting with one of these are shown to users. Everything else only goes to the server console. */
const USER_VISIBLE_LOG_PATTERN = /^(\[(?!debug\])[\w:-]+\]|WARNING:|ERROR:)/;

/** yt-dlp's note about writing output-path.txt is our own bookkeeping, and would only confuse users. */
const INTERNAL_LOG_TEXT = `' to: ${OUTPUT_PATH_FILE}`;

/** Log prefixes of yt-dlp post-processing steps (merging, converting, ...). */
const POSTPROCESSING_LOG_PATTERN = /^\[(Merger|VideoConvertor|VideoRemuxer|ExtractAudio|Fixup\w*|ModifyChapters)\]/;

export const JobStatus = Object.freeze({
    QUEUED: "queued",
    STARTING: "starting", // Looking up the video.
    DOWNLOADING: "downloading",
    PROCESSING: "processing", // Merging / converting.
    DONE: "done",
    ERROR: "error",
    CANCELLED: "cancelled",
});

const FINISHED_STATUSES = new Set([JobStatus.DONE, JobStatus.ERROR, JobStatus.CANCELLED]);

export const JobKind = Object.freeze({
    DOWNLOAD: "download",
    /** Re-encodes another job's finished file to H.264 (see createConversion). */
    REENCODE: "reencode",
});

/**
 * One download (or re-encode) request. Emits:
 *  - "state" whenever its public state changes (status, progress, ...)
 *  - "log" (line) for every new user-visible log line
 */
class DownloadJob extends EventEmitter {
    /**
     * @param {object} options Validated download options (see validateDownloadRequest).
     * @param {object} [extra]
     * @param {string} [extra.kind] One of JobKind.
     * @param {string} [extra.sourceFilePath] For re-encode jobs: the file to re-encode.
     */
    constructor(options, { kind = JobKind.DOWNLOAD, sourceFilePath = null } = {}) {
        super();
        this.id = randomUUID();
        this.kind = kind;
        this.options = options;
        this.sourceFilePath = sourceFilePath;
        this.directory = path.join(config.downloadsDir, this.id);
        this.abortController = new AbortController();

        this.status = JobStatus.QUEUED;
        this.queuePosition = null;
        this.title = null;
        this.channel = null;
        this.durationSeconds = null;
        this.progress = null;
        this.errorMessage = null;
        this.logLines = [];
        this.filePath = null;
        this.downloadFileName = null;

        // Filled in once the file is ready (see describeFinishedFile).
        this.videoCodec = null;
        this.videoHeight = null;
        this.playsOnAppleDevices = true;
        /** True once the file has been re-encoded to H.264. */
        this.wasConverted = false;
        /** Height of the best H.264 version the site offers (for the "compatible version" option), or null if none. */
        this.h264DownloadMaxHeight = null;

        this.createdAt = Date.now();
        this.finishedAt = null;
        this.lastSeenAt = Date.now();
        this.pendingProgressUpdate = null;
    }

    get isFinished() {
        return FINISHED_STATUSES.has(this.status);
    }

    get watcherCount() {
        return this.listenerCount("state");
    }

    /** State that is safe to send to the browser. */
    toPublicJSON({ includeLogs = false } = {}) {
        return {
            id: this.id,
            kind: this.kind,
            /** "original", "h264" or "converted" (see VIDEO_VERSIONS in validation.mjs). */
            version: this.options.preferH264 ? "h264" : this.options.convertToH264 ? "converted" : "original",
            status: this.status,
            queuePosition: this.queuePosition,
            title: this.title,
            channel: this.channel,
            durationSeconds: this.durationSeconds,
            audioOnly: this.options.audioOnly,
            progress: this.progress,
            error: this.errorMessage,
            fileName: this.downloadFileName,
            videoCodec: this.videoCodec,
            videoHeight: this.videoHeight,
            playsOnAppleDevices: this.playsOnAppleDevices,
            h264DownloadMaxHeight: this.h264DownloadMaxHeight,
            ...(includeLogs ? { logs: this.logLines } : {}),
        };
    }

    setStatus(status, changes = {}) {
        Object.assign(this, changes, { status });
        if (FINISHED_STATUSES.has(status)) {
            this.finishedAt = Date.now();
        }
        this.emitStateNow();
    }

    /** Sends a state update now, cancelling any pending throttled one. */
    emitStateNow() {
        clearTimeout(this.pendingProgressUpdate);
        this.pendingProgressUpdate = null;
        this.emit("state", this.toPublicJSON());
    }

    /** Sends a state update soon. Used for progress, which yt-dlp reports many times per second. */
    emitStateSoon() {
        if (this.pendingProgressUpdate === null) {
            this.pendingProgressUpdate = setTimeout(() => this.emitStateNow(), PROGRESS_UPDATE_INTERVAL_MS);
        }
    }

    addLogLine(rawLine) {
        console.log(`[job ${this.id.slice(0, 8)}] ${rawLine}`);
        if (!USER_VISIBLE_LOG_PATTERN.test(rawLine) || rawLine.endsWith(INTERNAL_LOG_TEXT)) {
            return;
        }
        let line = redactSensitiveInfo(rawLine);
        if (line.length > MAX_LOG_LINE_LENGTH) {
            line = line.slice(0, MAX_LOG_LINE_LENGTH) + "…";
        }
        this.logLines.push(line);
        if (this.logLines.length > MAX_LOG_LINES) {
            this.logLines.shift();
        }
        this.emit("log", line);
    }
}

export class JobManager {
    constructor() {
        /** @type {Map<string, DownloadJob>} */
        this.jobsById = new Map();
        /** @type {DownloadJob[]} */
        this.waitingJobs = [];
        this.runningJobCount = 0;
        this.cleanupTimer = setInterval(() => this.cleanUpOldJobs(), CLEANUP_INTERVAL_MS);
        this.cleanupTimer.unref();
    }

    /** Deletes everything left in the downloads folder by a previous run. */
    async initialize() {
        await rm(config.downloadsDir, { recursive: true, force: true });
        await mkdir(config.downloadsDir, { recursive: true });
    }

    createJob(options) {
        this.assertQueueHasRoom();
        return this.enqueue(new DownloadJob(options));
    }

    /**
     * Queues a job that re-encodes a finished download to H.264, so it plays on Apple devices. Used when the user
     * already has the original and wants a converted copy, so the video doesn't have to be downloaded again.
     */
    async createConversion(sourceJob) {
        if (sourceJob.status !== JobStatus.DONE) {
            throw new HttpError(409, "This download isn't finished yet.");
        }
        if (sourceJob.playsOnAppleDevices) {
            throw new HttpError(400, "This file is already H.264 (or another codec Apple devices can play).");
        }
        this.assertQueueHasRoom();

        const job = new DownloadJob({ ...sourceJob.options, convertToH264: true }, { kind: JobKind.REENCODE });
        // Work on our own link to the file, so it survives the original download being deleted or expiring.
        await mkdir(job.directory, { recursive: true });
        job.sourceFilePath = path.join(job.directory, `source${path.extname(sourceJob.filePath)}`);
        await link(sourceJob.filePath, job.sourceFilePath).catch(() => copyFile(sourceJob.filePath, job.sourceFilePath));
        job.title = sourceJob.title;
        job.channel = sourceJob.channel;
        job.durationSeconds = sourceJob.durationSeconds;
        return this.enqueue(job);
    }

    assertQueueHasRoom() {
        if (this.waitingJobs.length >= config.maxQueueLength) {
            throw new HttpError(503, "The download queue is full right now. Please try again in a few minutes.");
        }
    }

    enqueue(job) {
        this.jobsById.set(job.id, job);
        this.waitingJobs.push(job);
        this.startWaitingJobs();
        return job;
    }

    getJob(id) {
        const job = this.jobsById.get(id);
        if (!job) {
            throw new HttpError(404, "That download doesn't exist. It may have expired.");
        }
        job.lastSeenAt = Date.now();
        return job;
    }

    /** Cancels a job if it is still running, and deletes it along with its files. */
    async deleteJob(id) {
        const job = this.getJob(id);
        this.cancelJob(job);
        this.jobsById.delete(job.id);
        await rm(job.directory, { recursive: true, force: true });
    }

    cancelJob(job) {
        if (job.isFinished) {
            return;
        }
        const queueIndex = this.waitingJobs.indexOf(job);
        if (queueIndex !== -1) {
            this.waitingJobs.splice(queueIndex, 1);
            this.updateQueuePositions();
        }
        job.abortController.abort();
        job.setStatus(JobStatus.CANCELLED, { queuePosition: null, progress: null });
    }

    /** Cancels every job (used when the server shuts down). */
    cancelAllJobs() {
        for (const job of this.jobsById.values()) {
            this.cancelJob(job);
        }
    }

    startWaitingJobs() {
        while (this.runningJobCount < config.maxConcurrentDownloads && this.waitingJobs.length > 0) {
            const job = this.waitingJobs.shift();
            this.runningJobCount++;
            this.runJob(job).finally(() => {
                this.runningJobCount--;
                this.startWaitingJobs();
            });
        }
        this.updateQueuePositions();
    }

    updateQueuePositions() {
        this.waitingJobs.forEach((job, index) => {
            if (job.queuePosition !== index + 1) {
                job.queuePosition = index + 1;
                job.emitStateNow();
            }
        });
    }

    async runJob(job) {
        try {
            await mkdir(job.directory, { recursive: true });
            if (job.isFinished) {
                return; // Cancelled in the meantime.
            }
            if (job.kind === JobKind.REENCODE) {
                await this.reencode(job);
                return;
            }
            job.setStatus(JobStatus.STARTING, { queuePosition: null });
            await this.lookUpVideo(job);
            if (job.isFinished) {
                return;
            }
            job.setStatus(JobStatus.DOWNLOADING);
            await this.download(job);
        } catch (error) {
            if (job.isFinished) {
                return;
            }
            const isUserFacingError = [YtDlpError, ConversionError, HttpError].some((errorClass) => error instanceof errorClass);
            if (!isUserFacingError) {
                console.error(`[job ${job.id.slice(0, 8)}] Unexpected error:`, error);
            }
            job.setStatus(JobStatus.ERROR, {
                progress: null,
                errorMessage: isUserFacingError
                    ? redactSensitiveInfo(error.message)
                    : "Something went wrong on the server. Please try again.",
            });
        } finally {
            if (job.status === JobStatus.CANCELLED) {
                await rm(job.directory, { recursive: true, force: true });
            }
        }
    }

    /** Fetches the video's metadata, checks it can be downloaded, and saves it for the download step. */
    async lookUpVideo(job) {
        job.addLogLine("[info] Looking up video...");
        const { info, rawJson } = await fetchVideoInfo(job.options.url, { signal: job.abortController.signal });
        if (isPlaylist(info)) {
            throw new YtDlpError("Playlists are not supported. Please download videos individually.");
        }
        if (info.is_live) {
            throw new YtDlpError("Live streams can't be downloaded.");
        }
        if (typeof info.duration === "number") {
            if (info.duration > config.maxDurationSeconds) {
                throw new YtDlpError(
                    `This video is too long. The maximum length is ${formatDuration(config.maxDurationSeconds)}.`
                );
            }
            if (job.options.startSeconds !== null && job.options.startSeconds >= info.duration) {
                throw new YtDlpError(`The start time is past the end of the video (${formatDuration(info.duration)}).`);
            }
        }
        await writeFile(path.join(job.directory, INFO_JSON_FILE), rawJson);
        job.title = info.title ?? null;
        job.channel = info.channel ?? info.uploader ?? null;
        job.durationSeconds = typeof info.duration === "number" ? info.duration : null;
        // Offered when the downloaded file won't play on Apple devices. Not offered again for the H.264 version itself.
        job.h264DownloadMaxHeight = job.options.audioOnly || job.options.preferH264 ? null : findBestH264Height(info);
        job.emitStateNow();
    }

    async download(job) {
        const args = buildDownloadArgs(job.options, { infoJsonFile: INFO_JSON_FILE, outputPathFile: OUTPUT_PATH_FILE });
        let fileTooLarge = false;
        // When only part of the video is downloaded, yt-dlp hands the download to ffmpeg, which reports progress differently.
        const isClip = job.options.startSeconds !== null || job.options.endSeconds !== null;
        const clipLengthSeconds =
            isClip && (job.options.endSeconds ?? job.durationSeconds) !== null
                ? (job.options.endSeconds ?? job.durationSeconds) - (job.options.startSeconds ?? 0)
                : null;

        const result = await runYtDlp(args, {
            cwd: job.directory,
            timeoutMs: config.jobTimeoutMinutes * 60 * 1000,
            signal: job.abortController.signal,
            onLine: (line) => {
                const progress = parseProgressLine(line) ?? parseFfmpegProgressLine(line, clipLengthSeconds);
                if (progress) {
                    job.progress = progress;
                    job.emitStateSoon();
                    return;
                }
                if (/max-filesize/i.test(line)) {
                    fileTooLarge = true;
                }
                if (POSTPROCESSING_LOG_PATTERN.test(line) && job.status === JobStatus.DOWNLOADING) {
                    job.setStatus(JobStatus.PROCESSING, { progress: null });
                }
                job.addLogLine(line);
            },
        });

        if (result.aborted || job.isFinished) {
            return;
        }
        if (result.timedOut) {
            throw new YtDlpError(`The download took longer than ${config.jobTimeoutMinutes} minutes and was stopped.`);
        }
        if (fileTooLarge) {
            throw new YtDlpError(`This file is larger than the ${config.maxFileSizeMb} MB limit.`);
        }
        if (result.exitCode !== 0) {
            throw new YtDlpError(describeErrorLines(result.errorLines) ?? "The download failed. See the log for details.");
        }

        let filePath = await this.readOutputPath(job);
        await this.describeFinishedFile(job, filePath);
        if (job.options.convertToH264 && !job.playsOnAppleDevices) {
            filePath = await this.convertToH264(job, filePath);
        }
        this.finishJob(job, filePath);
    }

    /** Re-encodes another download's file to H.264 so it plays on Apple devices. */
    async reencode(job) {
        const outputPath = await this.convertToH264(job, job.sourceFilePath);
        this.finishJob(job, outputPath);
    }

    /**
     * Re-encodes a file in the job's folder to H.264, reporting progress, and deletes the source afterwards.
     * Returns the path of the converted file (or undefined if the job was cancelled).
     */
    async convertToH264(job, sourcePath) {
        const sourceInfo = await probeMediaFile(sourcePath);
        const convertHdrToSdr = sourceInfo.isHdr && (await supportsHdrToSdr());
        job.setStatus(JobStatus.PROCESSING, { queuePosition: null, progress: null });
        job.addLogLine(
            `[convert] Converting ${sourceInfo.videoCodec?.toUpperCase() ?? "video"} ` +
                `${sourceInfo.videoHeight ? `(${sourceInfo.videoHeight}p) ` : ""}to H.264. This may take a while...`
        );
        if (sourceInfo.isHdr && !convertHdrToSdr) {
            job.addLogLine("WARNING: This is an HDR video, and the server can't convert HDR to SDR, so colors may look washed out.");
        }

        // A different name from the source, which may itself be video.mp4.
        const outputPath = path.join(job.directory, "converted.mp4");
        let lastErrorLine = null;
        const result = await reencodeToH264(sourcePath, outputPath, {
            sourceInfo,
            convertHdrToSdr,
            cwd: job.directory,
            signal: job.abortController.signal,
            timeoutMs: config.jobTimeoutMinutes * 60 * 1000,
            onProgress: ({ percent, etaSeconds }) => {
                job.progress = { status: "converting", downloadedBytes: null, totalBytes: null, percent, bytesPerSecond: null, etaSeconds };
                job.emitStateSoon();
            },
            onErrorLine: (line) => {
                console.log(`[job ${job.id.slice(0, 8)}] ffmpeg: ${line}`); // May contain server paths, so not shown to users.
                lastErrorLine = line;
            },
        });

        if (result.aborted || job.isFinished) {
            return undefined;
        }
        if (result.timedOut) {
            throw new ConversionError(`The conversion took longer than ${config.jobTimeoutMinutes} minutes and was stopped.`);
        }
        if (result.exitCode !== 0) {
            console.error(`[job ${job.id.slice(0, 8)}] ffmpeg exited with code ${result.exitCode}: ${lastErrorLine}`);
            throw new ConversionError("The conversion failed.");
        }

        await rm(sourcePath, { force: true });
        job.wasConverted = true;
        await this.describeFinishedFile(job, outputPath);
        job.addLogLine("[convert] Done.");
        return outputPath;
    }

    /** Marks a job as done, naming the file after the video (with a note for the H.264 versions). */
    finishJob(job, filePath) {
        if (job.isFinished || !filePath) {
            return; // Cancelled.
        }
        const height = job.videoHeight ? ` ${job.videoHeight}p` : "";
        let versionNote = "";
        if (job.wasConverted) {
            versionNote = ` (H.264${height}, converted)`;
        } else if (job.options.preferH264) {
            versionNote = ` (H.264${height})`;
        }
        job.setStatus(JobStatus.DONE, {
            progress: null,
            filePath,
            downloadFileName: `${toSafeFileName(job.title) || "download"}${versionNote}${path.extname(filePath)}`,
        });
    }

    /** Records the finished file's codec and resolution, and whether it plays on Apple devices. */
    async describeFinishedFile(job, filePath) {
        try {
            const { videoCodec, videoHeight } = await probeMediaFile(filePath);
            Object.assign(job, { videoCodec, videoHeight, playsOnAppleDevices: playsOnAppleDevices(videoCodec) });
        } catch (error) {
            // Not knowing the codec only means no compatibility warning is shown, so the download still succeeds.
            console.error(`[job ${job.id.slice(0, 8)}] Couldn't inspect the downloaded file:`, error);
        }
    }

    /** Reads the final file path that yt-dlp wrote (see --print-to-file), and makes sure it's inside the job's folder. */
    async readOutputPath(job) {
        let writtenPath;
        try {
            writtenPath = (await readFile(path.join(job.directory, OUTPUT_PATH_FILE), "utf8")).trim().split("\n").pop();
        } catch {
            throw new YtDlpError("yt-dlp finished without producing a file. The video may have been skipped.");
        }
        let filePath;
        try {
            filePath = await realpath(path.resolve(job.directory, writtenPath));
        } catch {
            throw new YtDlpError("yt-dlp reported a file that doesn't exist.");
        }
        if (path.dirname(filePath) !== (await realpath(job.directory))) {
            throw new Error(`yt-dlp wrote a file outside the job directory: ${filePath}`);
        }
        return filePath;
    }

    /** Deletes finished jobs after their TTL, and cancels unfinished jobs nobody is watching anymore. */
    async cleanUpOldJobs() {
        const now = Date.now();
        for (const job of this.jobsById.values()) {
            const expired = job.isFinished && now - job.finishedAt > config.finishedJobTtlMinutes * 60 * 1000;
            const abandoned = !job.isFinished && job.watcherCount === 0 && now - job.lastSeenAt > ABANDONED_JOB_TIMEOUT_MS;
            if (expired || abandoned) {
                if (abandoned) {
                    console.log(`[job ${job.id.slice(0, 8)}] Nobody is watching this job anymore; cancelling it.`);
                }
                await this.deleteJob(job.id).catch((error) => console.error("Failed to clean up job:", error));
            }
        }
    }
}

/** Parses ffmpeg's "frame=... time=00:01:23.45 ... speed=2.0x" status lines into progress, given the clip's length. */
function parseFfmpegProgressLine(line, clipLengthSeconds) {
    const match = /^frame=.*\btime=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
    if (!match) {
        return null;
    }
    const elapsedSeconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    const speedMatch = /\bspeed=\s*(\d+(?:\.\d+)?)x/.exec(line);
    const speed = speedMatch ? Number(speedMatch[1]) : null;
    const percent = clipLengthSeconds ? Math.min(100, (elapsedSeconds / clipLengthSeconds) * 100) : null;
    return {
        status: "downloading",
        downloadedBytes: null,
        totalBytes: null,
        percent,
        bytesPerSecond: null,
        etaSeconds: clipLengthSeconds && speed ? Math.max(0, (clipLengthSeconds - elapsedSeconds) / speed) : null,
    };
}

/** Makes a video title safe to use as a file name. */
function toSafeFileName(title) {
    if (!title) {
        return "";
    }
    return title
        .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^\.+/, "")
        .slice(0, 150);
}

function formatDuration(totalSeconds) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = Math.floor(totalSeconds % 60);
    const pad = (number) => String(number).padStart(2, "0");
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}
