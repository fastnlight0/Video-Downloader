import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { config } from "./config.mjs";
import { HttpError } from "./http-error.mjs";

export const VIDEO_FILE_TYPES = ["mp4", "mkv", "webm", "mov"];
export const AUDIO_FILE_TYPES = ["mp3", "m4a", "opus", "flac", "wav"];

/**
 * Which version of a video to produce. The alternatives exist because QuickTime / the iOS Files app can't play VP9.
 *  - original:  the best quality, as the site provides it.
 *  - h264:      the site's own H.264 version (plays everywhere; on YouTube at most 1080p).
 *  - converted: the original, re-encoded to H.264 if it isn't already (full quality, but slow).
 */
export const VIDEO_VERSIONS = ["original", "h264", "converted"];

const MAX_URL_LENGTH = 2048;
const MAX_FORMAT_LENGTH = 200;

/** Characters allowed in a yt-dlp format selector, e.g. "137+140", "bv*[height<=720]+ba/b". */
const FORMAT_SELECTOR_PATTERN = /^[\w+\-*/[\]=<>!?.,:^$~()]+$/;

/** HH:MM:SS, MM:SS or SS. */
const TIMESTAMP_PATTERN = /^(\d{1,5})(?::(\d{1,2}))?(?::(\d{1,2}))?$/;

/** Address ranges a user-supplied URL must never point at (loopback, private networks, cloud metadata, etc). */
const blockedAddresses = new BlockList();
for (const [network, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
]) {
    blockedAddresses.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
    ["::", 128],
    ["::1", 128],
    // IPv4-mapped addresses (::ffff:127.0.0.1 etc.) don't need a rule: BlockList checks them against the IPv4 rules above.
    ["64:ff9b::", 96], // NAT64
    ["fc00::", 7], // unique local
    ["fe80::", 10], // link local
    ["ff00::", 8], // multicast
]) {
    blockedAddresses.addSubnet(network, prefix, "ipv6");
}

/**
 * Checks that the input is an http(s) URL whose host resolves only to public addresses,
 * and returns it in normalized form.
 *
 * Note: this cannot fully prevent DNS rebinding or redirects to internal hosts, because yt-dlp
 * does its own DNS lookups and follows redirects. It stops the straightforward cases.
 */
export async function validateVideoUrl(input) {
    if (typeof input !== "string" || input.trim() === "") {
        throw new HttpError(400, "Please enter a URL.");
    }
    const trimmed = input.trim();
    if (trimmed.length > MAX_URL_LENGTH) {
        throw new HttpError(400, "That URL is too long.");
    }

    let url;
    try {
        url = new URL(trimmed);
    } catch {
        throw new HttpError(400, "That doesn't look like a valid URL. Make sure it starts with http:// or https://");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new HttpError(400, "Only http:// and https:// URLs are supported.");
    }
    if (url.username || url.password) {
        throw new HttpError(400, "URLs containing a username or password are not supported.");
    }

    if (!config.allowPrivateUrls) {
        await assertHostIsPublic(url.hostname);
    }
    return url.href;
}

async function assertHostIsPublic(hostname) {
    const bareHostname = hostname.replace(/^\[|\]$/g, ""); // IPv6 literals are wrapped in brackets
    let addresses;
    if (isIP(bareHostname)) {
        addresses = [{ address: bareHostname, family: isIP(bareHostname) }];
    } else {
        try {
            addresses = await lookup(bareHostname, { all: true, verbatim: true });
        } catch {
            throw new HttpError(400, "Couldn't find the website in that URL. Check it for typos.");
        }
    }
    for (const { address, family } of addresses) {
        if (blockedAddresses.check(address, family === 6 ? "ipv6" : "ipv4")) {
            throw new HttpError(400, "That URL points to a private or local address, which is not allowed.");
        }
    }
}

/** Converts "HH:MM:SS", "MM:SS" or "SS" into a number of seconds. */
export function parseTimestamp(input, fieldName) {
    const text = String(input).trim();
    const match = TIMESTAMP_PATTERN.exec(text);
    if (!match) {
        throw new HttpError(400, `${fieldName} must be in HH:MM:SS, MM:SS, or SS format.`);
    }
    const parts = match.slice(1).filter((part) => part !== undefined).map(Number);
    // Every part after the first is minutes or seconds, so must be below 60.
    if (parts.slice(1).some((part) => part >= 60)) {
        throw new HttpError(400, `${fieldName} has a minutes or seconds value of 60 or more.`);
    }
    return parts.reduce((total, part) => total * 60 + part, 0);
}

/**
 * Validates the JSON body of POST /api/downloads and returns normalized options.
 *
 * @returns {Promise<{url: string, audioOnly: boolean, startSeconds: number|null, endSeconds: number|null,
 *                    fileType: string, format: string|null, preferH264: boolean, convertToH264: boolean}>}
 */
export async function validateDownloadRequest(body) {
    if (typeof body !== "object" || body === null) {
        throw new HttpError(400, "Request body must be a JSON object.");
    }

    const url = await validateVideoUrl(body.url);
    let audioOnly = body.audioOnly === true;

    const startSeconds = hasValue(body.startTime) ? parseTimestamp(body.startTime, "Start time") : null;
    const endSeconds = hasValue(body.endTime) ? parseTimestamp(body.endTime, "End time") : null;
    if (startSeconds !== null && endSeconds !== null && endSeconds <= startSeconds) {
        throw new HttpError(400, "End time must be after the start time.");
    }

    // "auto" = most compatible (mp4 for video, m4a for audio), "original" = whatever the site provides.
    let fileType = hasValue(body.fileType) ? String(body.fileType).trim().toLowerCase() : "auto";
    if (fileType !== "auto" && fileType !== "original") {
        if (AUDIO_FILE_TYPES.includes(fileType)) {
            audioOnly = true; // Asking for an audio file type implies an audio-only download.
        } else if (!VIDEO_FILE_TYPES.includes(fileType)) {
            throw new HttpError(
                400,
                `Unsupported file type. Choose one of: ${[...VIDEO_FILE_TYPES, ...AUDIO_FILE_TYPES].join(", ")}.`
            );
        } else if (audioOnly) {
            throw new HttpError(400, `${fileType} is a video file type, so it can't be used for an audio-only download.`);
        }
    }

    let format = null;
    if (hasValue(body.format)) {
        format = String(body.format).trim();
        if (format.length > MAX_FORMAT_LENGTH || !FORMAT_SELECTOR_PATTERN.test(format)) {
            throw new HttpError(400, "Invalid format. Use a format ID from the list (e.g. 137+140) or a format selector.");
        }
    }

    const version = hasValue(body.version) ? String(body.version).trim() : "original";
    if (!VIDEO_VERSIONS.includes(version)) {
        throw new HttpError(400, `Unknown version. Choose one of: ${VIDEO_VERSIONS.join(", ")}.`);
    }
    if (version !== "original") {
        if (audioOnly) {
            throw new HttpError(400, "The H.264 versions are only for videos, not audio-only downloads.");
        }
        // Both alternatives produce an H.264 mp4. A custom format would override the H.264 preference, so it's dropped.
        fileType = "mp4";
        if (version === "h264") {
            format = null;
        }
    }

    return {
        url,
        audioOnly,
        startSeconds,
        endSeconds,
        fileType,
        format,
        preferH264: version === "h264",
        convertToH264: version === "converted",
    };
}

function hasValue(value) {
    return value !== undefined && value !== null && String(value).trim() !== "";
}
