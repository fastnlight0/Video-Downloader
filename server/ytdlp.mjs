import { config } from "./config.mjs";
import { runProcess } from "./process.mjs";

const MAX_INFO_JSON_BYTES = 64 * 1024 * 1024;
const PROGRESS_LINE_PREFIX = "__progress__ ";

/** Arguments used for every yt-dlp invocation. --ignore-config stops a config file on the server from changing behaviour. */
const COMMON_ARGS = ["--ignore-config", "--no-playlist", "--color", "never"];

/**
 * Format sort orders (see yt-dlp's --format-sort). Quality (resolution, fps, HDR) always comes first; the codec
 * preference is only a tiebreaker between streams of equal quality. On YouTube, for example, anything above 1080p is
 * VP9/AV1 only, so putting H.264 first would cap downloads at 1080p.
 */
const QUALITY_FIRST_PREFER_H264_SORT = "lang,quality,res,fps,hdr:12,vcodec:h264,acodec:aac";
const QUALITY_FIRST_PREFER_VP9_SORT = "lang,quality,res,fps,hdr:12,vcodec:vp9,acodec:opus";
/** H.264 above everything else. Used for compatible versions (see preferH264) and for mov, which can't hold VP9/AV1 (so the alternative would be a slow re-encode). */
const H264_FIRST_SORT = "vcodec:h264,lang,quality,res,fps,hdr:12,acodec:aac";

/** Extra ffmpeg arguments for when a real re-encode is unavoidable: much faster, at the cost of a slightly larger file. */
const FAST_H264_ENCODE_ARGS = "VideoConvertor:-preset veryfast";
const FAST_VP9_ENCODE_ARGS = "VideoConvertor:-deadline realtime -cpu-used 8";

/**
 * Runs yt-dlp with the given arguments (see runProcess for the options). "ERROR:" lines are also collected
 * into errorLines, so callers can show the user what went wrong.
 *
 * @returns {Promise<{exitCode: number|null, stdout: string, errorLines: string[], timedOut: boolean, aborted: boolean}>}
 */
export async function runYtDlp(args, { onLine, ...options } = {}) {
    const errorLines = [];
    const result = await runProcess("yt-dlp", [...COMMON_ARGS, ...args], {
        ...options,
        maxStdoutBytes: MAX_INFO_JSON_BYTES,
        onLine: (line) => {
            if (line.startsWith("ERROR:")) {
                errorLines.push(line);
            }
            onLine?.(line);
        },
    });
    return { ...result, errorLines };
}

/**
 * Fetches metadata for a URL. Playlists are only listed (not fully extracted), so detecting them is fast.
 * Pass formatSelectionArgs (see buildFormatSelectionArgs) to have yt-dlp also pick the formats it would download,
 * which describeSelectedFormat can then read.
 *
 * @returns {Promise<{info: object, rawJson: string}>}
 */
export async function fetchVideoInfo(url, { signal, formatSelectionArgs = [] } = {}) {
    // "--" marks the end of options: the URL can never be interpreted as a yt-dlp option, even if it starts with "-".
    const result = await runYtDlp(["--dump-single-json", "--flat-playlist", ...formatSelectionArgs, "--", url], {
        collectStdout: true,
        timeoutMs: 90_000,
        signal,
    });
    if (result.aborted) {
        throw new YtDlpError("Cancelled.");
    }
    if (result.timedOut) {
        throw new YtDlpError("Timed out while looking up the video.");
    }
    if (result.exitCode !== 0) {
        throw new YtDlpError(describeErrorLines(result.errorLines) ?? "Couldn't find a video at that URL.");
    }
    try {
        return { info: JSON.parse(result.stdout), rawJson: result.stdout };
    } catch {
        throw new YtDlpError("Couldn't read the video information.");
    }
}

/** Returns true if the metadata describes a playlist/channel rather than a single video. */
export function isPlaylist(info) {
    return info._type === "playlist" || info._type === "multi_video";
}

/** Picks out the fields the "List formats" table needs. In particular, the format URLs (which embed the server's IP) are left out. */
export function summarizeFormats(info) {
    return (info.formats ?? []).map((format) => ({
        id: format.format_id,
        extension: format.ext,
        resolution: format.resolution,
        note: format.format_note ?? null,
        fps: format.fps ?? null,
        videoCodec: format.vcodec ?? null,
        audioCodec: format.acodec ?? null,
        videoBitrate: format.vbr ?? null,
        audioBitrate: format.abr ?? null,
        fileSize: format.filesize ?? format.filesize_approx ?? null,
    }));
}

/**
 * The video codec and height yt-dlp picked, for metadata fetched with formatSelectionArgs. The codec uses ffprobe's
 * names (h264, hevc, vp9, av1, ...). Returns null if there's no video or the site doesn't say which codec it uses.
 */
export function describeSelectedFormat(info) {
    const videoCodec = toFfprobeCodecName(info.vcodec);
    return videoCodec ? { videoCodec, videoHeight: info.height ?? null } : null;
}

/** Converts yt-dlp's codec strings ("avc1.64002A", "vp09.00.51.08", "av01.0.08M.08", ...) into ffprobe's names. */
function toFfprobeCodecName(ytDlpCodec) {
    if (!ytDlpCodec || ytDlpCodec === "none") {
        return null;
    }
    const codec = ytDlpCodec.toLowerCase();
    if (/^(avc|h264)/.test(codec)) return "h264";
    if (/^(hev|hvc|h265|hevc)/.test(codec)) return "hevc";
    if (/^(vp09|vp9)/.test(codec)) return "vp9";
    if (/^(vp08|vp8)/.test(codec)) return "vp8";
    if (/^(av01|av1)/.test(codec)) return "av1";
    return codec.split(".")[0];
}

/** The height of the best H.264 video the site offers (e.g. 1080), or null if it offers none. */
export function findBestH264Height(info) {
    const heights = (info.formats ?? [])
        .filter((format) => /^(avc1|h264)/i.test(format.vcodec ?? "") && typeof format.height === "number")
        .map((format) => format.height);
    return heights.length > 0 ? Math.max(...heights) : null;
}

/**
 * Builds the yt-dlp arguments for a download. yt-dlp is run inside the job's own folder, and reads metadata from
 * info.json (written by the job) instead of fetching the page a second time.
 *
 * @param {{audioOnly: boolean, startSeconds: number|null, endSeconds: number|null, fileType: string, format: string|null,
 *          preferH264?: boolean}} options
 */
export function buildDownloadArgs(options, { infoJsonFile, outputPathFile }) {
    const args = [
        "--no-quiet",
        "--newline",
        "--no-mtime",
        "--load-info-json",
        infoJsonFile,
        "--max-filesize",
        `${config.maxFileSizeMb}M`,
        "--progress-template",
        `download:${PROGRESS_LINE_PREFIX}%(progress.status)s %(progress.downloaded_bytes)s ` +
            "%(progress.total_bytes,progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s",
        // Writes the final file path (after all conversions) to a file, so we don't have to guess it.
        "--print-to-file",
        "after_move:filepath",
        outputPathFile,
        "--output",
        "video.%(ext)s",
    ];

    if (options.startSeconds !== null || options.endSeconds !== null) {
        args.push("--download-sections", `*${options.startSeconds ?? 0}-${options.endSeconds ?? "inf"}`);
    }

    args.push(...buildFormatSelectionArgs(options));
    return args;
}

/**
 * The arguments that decide which formats yt-dlp picks and what it converts them to. Shared by the download and by
 * metadata lookups, so a lookup can tell in advance what a download would produce.
 */
export function buildFormatSelectionArgs(options) {
    const args = [];
    if (options.audioOnly) {
        args.push("--format", options.format ?? "ba/b", "--extract-audio");
        if (options.fileType === "auto") {
            // Prefer AAC audio so m4a needs no re-encode.
            args.push("--format-sort", "acodec:aac", "--audio-format", "m4a");
        } else if (options.fileType !== "original") {
            args.push("--audio-format", options.fileType);
        }
        return args;
    }

    if (options.format) {
        args.push("--format", options.format);
    }
    switch (options.fileType) {
        case "auto":
        case "mp4":
            // mp4 can hold H.264, VP9, AV1, AAC and Opus, so the best streams are merged/remuxed without re-encoding.
            // preferH264 is set for the "compatible version" of a download (H.264 plays on Apple devices).
            args.push("--format-sort", options.preferH264 ? H264_FIRST_SORT : QUALITY_FIRST_PREFER_H264_SORT);
            args.push("--merge-output-format", "mp4", "--remux-video", "mp4");
            break;
        case "mov":
            args.push("--format-sort", H264_FIRST_SORT, "--merge-output-format", "mov/mkv", "--recode-video", "mov");
            args.push("--postprocessor-args", FAST_H264_ENCODE_ARGS);
            break;
        case "webm":
            // webm holds VP9, AV1 and Opus. Only an H.264-only source needs re-encoding.
            args.push("--format-sort", QUALITY_FIRST_PREFER_VP9_SORT, "--merge-output-format", "webm/mkv", "--recode-video", "webm");
            args.push("--postprocessor-args", FAST_VP9_ENCODE_ARGS);
            break;
        case "mkv":
            // mkv can hold any codec, so remuxing (no re-encode) is always enough.
            args.push("--merge-output-format", "mkv", "--remux-video", "mkv");
            break;
        case "original":
            break;
        default:
            throw new Error(`Unhandled file type: ${options.fileType}`);
    }
    return args;
}

/**
 * Parses a progress line produced by the --progress-template above.
 *
 * @returns {{status: string, downloadedBytes: number|null, totalBytes: number|null, percent: number|null,
 *            bytesPerSecond: number|null, etaSeconds: number|null} | null} null if the line is not a progress line.
 */
export function parseProgressLine(line) {
    if (!line.startsWith(PROGRESS_LINE_PREFIX)) {
        return null;
    }
    const [status, downloaded, total, speed, eta] = line.slice(PROGRESS_LINE_PREFIX.length).split(" ");
    const toNumber = (value) => {
        const number = Number(value);
        return value === undefined || value === "NA" || !Number.isFinite(number) ? null : number;
    };
    const downloadedBytes = toNumber(downloaded);
    const totalBytes = toNumber(total);
    return {
        status,
        downloadedBytes,
        totalBytes,
        percent: downloadedBytes !== null && totalBytes ? Math.min(100, (downloadedBytes / totalBytes) * 100) : null,
        bytesPerSecond: toNumber(speed),
        etaSeconds: toNumber(eta),
    };
}

/** Turns yt-dlp's "ERROR: ..." lines into a single message, or null if there were none. */
export function describeErrorLines(errorLines) {
    if (errorLines.length === 0) {
        return null;
    }
    return errorLines[errorLines.length - 1].replace(/^ERROR:\s*/, "");
}

/** An error from yt-dlp whose message is safe to show to the user (after redaction). */
export class YtDlpError extends Error {}
