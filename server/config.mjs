import path from "node:path";
import { fileURLToPath } from "node:url";

/** Reads a positive integer from an environment variable, falling back to a default. */
function readPositiveInt(name, defaultValue) {
    const rawValue = process.env[name];
    if (rawValue === undefined || rawValue === "") {
        return defaultValue;
    }
    const value = Number(rawValue);
    if (!Number.isInteger(value) || value < 1) {
        throw new Error(`Environment variable ${name} must be a positive integer (got "${rawValue}")`);
    }
    return value;
}

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const config = Object.freeze({
    port: readPositiveInt("PORT", 3000),

    /** How many downloads may run at the same time. Additional requests wait in a queue. */
    maxConcurrentDownloads: readPositiveInt("MAX_CONCURRENT_DOWNLOADS", 1),

    /** How many downloads may be waiting in the queue before new requests are refused. */
    maxQueueLength: readPositiveInt("MAX_QUEUE_LENGTH", 20),

    /** Largest file yt-dlp will download, in megabytes. */
    maxFileSizeMb: readPositiveInt("MAX_FILESIZE_MB", 2048),

    /** Longest video (in seconds) that may be downloaded. */
    maxDurationSeconds: readPositiveInt("MAX_DURATION_SECONDS", 3 * 60 * 60),

    /** How long a finished download stays available before its file is deleted. */
    finishedJobTtlMinutes: readPositiveInt("FINISHED_JOB_TTL_MINUTES", 15),

    /** A single download (including conversion) is killed if it takes longer than this. */
    jobTimeoutMinutes: readPositiveInt("JOB_TIMEOUT_MINUTES", 60),

    /** Allow URLs that point at private/loopback addresses. Only enable for local testing. */
    allowPrivateUrls: process.env.ALLOW_PRIVATE_URLS === "true",

    publicDir: path.join(projectRoot, "public"),

    /** Every job gets its own sub-folder in here. The folder is wiped on startup. */
    downloadsDir: path.join(projectRoot, "downloads"),
});
