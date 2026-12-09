import { runProcess } from "./process.mjs";

/** An error from a conversion whose message is safe to show to the user. */
export class ConversionError extends Error {}

/**
 * Video codecs that QuickTime Player (Mac) and the Files app (iPhone/iPad) can play.
 * Notably missing: VP9 (not supported at all) and AV1 (only on recent hardware, e.g. M3 / A17 Pro and newer).
 */
const APPLE_PLAYABLE_VIDEO_CODECS = new Set(["h264", "hevc", "mpeg4", "prores", "mjpeg"]);

/** Audio codecs that can be copied into an mp4 as-is when re-encoding. Anything else is converted to AAC. */
const MP4_COMPATIBLE_AUDIO_CODECS = new Set(["aac", "mp3", "alac"]);

/** Transfer characteristics used by HDR video (PQ and HLG). */
const HDR_COLOR_TRANSFERS = new Set(["smpte2084", "arib-std-b67"]);

/** Converts HDR to SDR so colours don't look washed out. Needs ffmpeg built with zimg (zscale filter). */
const HDR_TO_SDR_FILTER =
    "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0," +
    "zscale=t=bt709:m=bt709:r=tv,format=yuv420p";

/** Cached result of supportsHdrToSdr(). */
let hdrToSdrSupport = null;

/**
 * Reads the codecs and resolution of a media file with ffprobe.
 *
 * @returns {Promise<{videoCodec: string|null, videoHeight: number|null, isHdr: boolean, audioCodec: string|null,
 *                    durationSeconds: number|null}>}
 */
export async function probeMediaFile(filePath) {
    const result = await runProcess(
        "ffprobe",
        [
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,codec_name,height,color_transfer:stream_disposition=attached_pic:format=duration",
            "-of",
            "json",
            filePath,
        ],
        { collectStdout: true, timeoutMs: 30_000 }
    );
    if (result.exitCode !== 0) {
        throw new Error(`ffprobe failed on ${filePath}`);
    }
    const { streams = [], format = {} } = JSON.parse(result.stdout);
    // Cover art embedded in a file shows up as a video stream; skip it.
    const videoStream = streams.find((stream) => stream.codec_type === "video" && !stream.disposition?.attached_pic);
    const audioStream = streams.find((stream) => stream.codec_type === "audio");
    const durationSeconds = Number(format.duration);
    return {
        videoCodec: videoStream?.codec_name ?? null,
        videoHeight: videoStream?.height ?? null,
        isHdr: HDR_COLOR_TRANSFERS.has(videoStream?.color_transfer),
        audioCodec: audioStream?.codec_name ?? null,
        durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : null,
    };
}

/** True if a file with this video codec (null = audio only) plays in QuickTime / the iOS Files app. */
export function playsOnAppleDevices(videoCodec) {
    return videoCodec === null || APPLE_PLAYABLE_VIDEO_CODECS.has(videoCodec);
}

/** Whether this ffmpeg build can convert HDR to SDR (needs the zscale and tonemap filters). */
export async function supportsHdrToSdr() {
    if (hdrToSdrSupport === null) {
        const result = await runProcess("ffmpeg", ["-hide_banner", "-filters"], { collectStdout: true, timeoutMs: 10_000 });
        hdrToSdrSupport = / zscale /.test(result.stdout) && / tonemap /.test(result.stdout);
    }
    return hdrToSdrSupport;
}

/**
 * Re-encodes a video to H.264/AAC in an mp4, which plays on practically every device (including Apple's built-in
 * players). Keeps the original resolution and frame rate.
 *
 * @param {object} options
 * @param {{audioCodec: string|null, isHdr: boolean, durationSeconds: number|null}} options.sourceInfo From probeMediaFile.
 * @param {boolean} options.convertHdrToSdr Tone-map HDR to SDR (see supportsHdrToSdr).
 * @param {(progress: {percent: number|null, etaSeconds: number|null}) => void} options.onProgress
 * @param {(line: string) => void} options.onErrorLine ffmpeg's error output.
 * @returns {Promise<{exitCode: number|null, timedOut: boolean, aborted: boolean}>}
 */
export async function reencodeToH264(sourcePath, outputPath, { sourceInfo, convertHdrToSdr, onProgress, onErrorLine, cwd, signal, timeoutMs }) {
    const audioArgs = MP4_COMPATIBLE_AUDIO_CODECS.has(sourceInfo.audioCodec) ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "192k"];
    const args = [
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        "-y",
        "-i",
        sourcePath,
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        ...(sourceInfo.isHdr && convertHdrToSdr ? ["-vf", HDR_TO_SDR_FILTER] : []),
        "-c:v",
        "libx264",
        // veryfast: much quicker than the default preset; crf 20: visually close to the source.
        "-preset",
        "veryfast",
        "-crf",
        "20",
        // Apple's players can't play 10-bit H.264.
        "-pix_fmt",
        "yuv420p",
        ...audioArgs,
        "-movflags",
        "+faststart",
        // Machine-readable progress on stdout ("out_time_us=...", "speed=...").
        "-progress",
        "pipe:1",
        "-nostats",
        outputPath,
    ];

    let speed = null;
    return runProcess("ffmpeg", args, {
        cwd,
        signal,
        timeoutMs,
        onLine: (line) => {
            const progressMatch = /^(\w+)=(.*)$/.exec(line);
            if (!progressMatch) {
                onErrorLine(line); // With "-v error", anything that isn't a progress key=value line is an error.
                return;
            }
            const [, key, value] = progressMatch;
            if (key === "speed") {
                speed = Number.parseFloat(value) || null;
            } else if (key === "out_time_us") {
                const encodedSeconds = Number(value) / 1_000_000;
                const total = sourceInfo.durationSeconds;
                if (!Number.isFinite(encodedSeconds) || encodedSeconds < 0) {
                    return;
                }
                onProgress({
                    percent: total ? Math.min(100, (encodedSeconds / total) * 100) : null,
                    etaSeconds: total && speed ? Math.max(0, (total - encodedSeconds) / speed) : null,
                });
            }
        },
    });
}
