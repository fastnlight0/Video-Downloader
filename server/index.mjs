import { spawnSync } from "node:child_process";
import express from "express";
import { config } from "./config.mjs";
import { HttpError } from "./http-error.mjs";
import { JobManager, JobStatus } from "./jobs.mjs";
import { redactSensitiveInfo } from "./redact.mjs";
import { playsOnAppleDevices } from "./ffmpeg.mjs";
import {
    YtDlpError,
    buildFormatSelectionArgs,
    describeSelectedFormat,
    fetchVideoInfo,
    findBestH264Height,
    isPlaylist,
    summarizeFormats,
} from "./ytdlp.mjs";
import { validateDownloadRequest } from "./validation.mjs";

/** Limits how many "List formats" lookups can run at once, since each one starts a yt-dlp process. */
const MAX_CONCURRENT_INFO_LOOKUPS = 3;
const SSE_KEEP_ALIVE_INTERVAL_MS = 20 * 1000;

checkRequiredProgramsAreInstalled();

const jobManager = new JobManager();
await jobManager.initialize();

const app = express();
app.disable("x-powered-by");
app.use(setSecurityHeaders);
app.use(express.json({ limit: "10kb" }));
app.use(express.static(config.publicDir));

let runningInfoLookups = 0;

/**
 * Looks up a video's title, channel, duration and available formats, and which video codec a download with the
 * given options would produce (so Apple users can be warned about VP9 before downloading).
 */
app.post("/api/video-info", async (req, res) => {
    // Takes the same options as POST /api/downloads, so it can report what that download would produce.
    const options = await validateDownloadRequest(req.body);
    if (runningInfoLookups >= MAX_CONCURRENT_INFO_LOOKUPS) {
        throw new HttpError(503, "The server is busy. Please try again in a moment.");
    }
    runningInfoLookups++;
    try {
        const { info } = await fetchVideoInfo(options.url, { formatSelectionArgs: buildFormatSelectionArgs(options) });
        const playlist = isPlaylist(info);
        const selectedFormat = playlist ? null : describeSelectedFormat(info);
        res.json({
            title: info.title ?? null,
            channel: info.channel ?? info.uploader ?? null,
            durationSeconds: info.duration ?? null,
            isPlaylist: playlist,
            formats: playlist ? [] : summarizeFormats(info),
            // The video the download would produce, or null if unknown / audio only.
            selectedFormat: selectedFormat && {
                ...selectedFormat,
                playsOnAppleDevices: playsOnAppleDevices(selectedFormat.videoCodec),
            },
            h264MaxHeight: playlist ? null : findBestH264Height(info),
        });
    } finally {
        runningInfoLookups--;
    }
});

/** Queues a new download. Responds with the job's state, including the ID used by the other endpoints. */
app.post("/api/downloads", async (req, res) => {
    const options = await validateDownloadRequest(req.body);
    const job = jobManager.createJob(options);
    res.status(202).location(`/api/downloads/${job.id}`).json(job.toPublicJSON());
});

/** The current state of a download. Lets the browser catch up if it missed any events. */
app.get("/api/downloads/:id", (req, res) => {
    res.json(jobManager.getJob(req.params.id).toPublicJSON({ includeLogs: true }));
});

/**
 * Server-sent events for a download. The first event ("snapshot") is the full current state including logs,
 * so a browser that reconnects never misses anything. After that:
 *  - "state": the job's state changed (status, progress, queue position, ...)
 *  - "log": a new log line ({ line })
 */
app.get("/api/downloads/:id/events", (req, res) => {
    const job = jobManager.getJob(req.params.id);
    res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no", // Stops nginx from buffering the stream, if it's behind one.
    });

    const sendEvent = (eventName, data) => res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    const onStateChange = (state) => sendEvent("state", state);
    const onLogLine = (line) => sendEvent("log", { line });

    sendEvent("snapshot", job.toPublicJSON({ includeLogs: true }));
    job.on("state", onStateChange);
    job.on("log", onLogLine);
    const keepAliveTimer = setInterval(() => res.write(": keep-alive\n\n"), SSE_KEEP_ALIVE_INTERVAL_MS);

    req.on("close", () => {
        clearInterval(keepAliveTimer);
        job.off("state", onStateChange);
        job.off("log", onLogLine);
        job.lastSeenAt = Date.now();
    });
});

/** The downloaded file. Can be fetched more than once until the job expires. */
app.get("/api/downloads/:id/file", (req, res, next) => {
    const job = jobManager.getJob(req.params.id);
    if (job.status !== JobStatus.DONE) {
        throw new HttpError(409, "This download isn't finished yet.");
    }
    res.download(job.filePath, job.downloadFileName, (error) => {
        if (error && !res.headersSent) {
            next(new HttpError(410, "This file is no longer available."));
        }
    });
});

/**
 * Queues a copy of a finished download re-encoded to H.264, so it plays on Apple devices (QuickTime and the iOS Files
 * app can't play VP9). Reuses the already-downloaded file instead of downloading the video again.
 */
app.post("/api/downloads/:id/convert", async (req, res) => {
    const job = await jobManager.createConversion(jobManager.getJob(req.params.id));
    res.status(202).location(`/api/downloads/${job.id}`).json(job.toPublicJSON());
});

/** Cancels a download (if it's still running) and deletes its files. */
app.delete("/api/downloads/:id", async (req, res) => {
    await jobManager.deleteJob(req.params.id);
    res.status(204).end();
});

app.use("/api", (req, res) => {
    res.status(404).json({ error: "Not found." });
});

app.use((error, req, res, next) => {
    if (res.headersSent) {
        next(error);
        return;
    }
    if (error instanceof HttpError) {
        res.status(error.status).json({ error: error.message });
    } else if (error instanceof YtDlpError) {
        res.status(422).json({ error: redactSensitiveInfo(error.message) });
    } else if (error.type === "entity.parse.failed") {
        res.status(400).json({ error: "Request body must be valid JSON." });
    } else if (error.type === "entity.too.large") {
        res.status(413).json({ error: "Request body is too large." });
    } else {
        console.error("Unexpected error handling", req.method, req.url, error);
        res.status(500).json({ error: "Something went wrong on the server." });
    }
});

const server = app.listen(config.port, () => {
    console.log(`Video Downloader listening on http://localhost:${config.port}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
        console.log(`Received ${signal}, shutting down.`);
        jobManager.cancelAllJobs(); // Also stops the yt-dlp/ffmpeg processes.
        server.close();
        server.closeAllConnections();
        process.exit(0);
    });
}

function setSecurityHeaders(req, res, next) {
    res.set({
        "Content-Security-Policy":
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
            "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
    });
    next();
}

function checkRequiredProgramsAreInstalled() {
    for (const [program, versionFlag] of [
        ["yt-dlp", "--version"],
        ["ffmpeg", "-version"],
        ["ffprobe", "-version"],
    ]) {
        const result = spawnSync(program, [versionFlag], { stdio: "ignore" });
        if (result.error || result.status !== 0) {
            console.error(`${program} was not found. Please install it and make sure it's on your PATH.`);
            process.exit(1);
        }
    }
}
