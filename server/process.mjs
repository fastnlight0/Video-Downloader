import { spawn } from "node:child_process";

/**
 * Runs a program with the given arguments. Arguments are passed directly to the process (no shell is involved),
 * so nothing in them can be interpreted as a shell command.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {object} [options]
 * @param {(line: string) => void} [options.onLine] Called for every line of stdout/stderr (unless collectStdout is set, in which case only stderr).
 * @param {boolean} [options.collectStdout] Return stdout as a string instead of splitting it into lines.
 * @param {number} [options.maxStdoutBytes] With collectStdout: kill the process if it writes more than this.
 * @param {string} [options.cwd]
 * @param {number} [options.timeoutMs]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{exitCode: number|null, stdout: string, timedOut: boolean, aborted: boolean}>}
 */
export function runProcess(command, args, { onLine, collectStdout = false, maxStdoutBytes, cwd, timeoutMs, signal } = {}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            resolve({ exitCode: null, stdout: "", timedOut: false, aborted: true });
            return;
        }

        const useProcessGroup = process.platform !== "win32";
        const child = spawn(command, args, {
            cwd,
            stdio: ["ignore", "pipe", "pipe"],
            // Own process group, so that killing it also kills any processes it starts (e.g. yt-dlp starting ffmpeg).
            detached: useProcessGroup,
        });

        const stdoutChunks = [];
        let stdoutBytes = 0;
        let timedOut = false;
        let aborted = false;

        const killChild = () => {
            try {
                if (useProcessGroup) {
                    process.kill(-child.pid, "SIGTERM");
                } else {
                    child.kill("SIGTERM");
                }
            } catch {
                // The process already exited.
            }
        };

        if (collectStdout) {
            child.stdout.on("data", (chunk) => {
                stdoutBytes += chunk.length;
                if (maxStdoutBytes && stdoutBytes > maxStdoutBytes) {
                    killChild();
                    return;
                }
                stdoutChunks.push(chunk);
            });
        } else {
            splitIntoLines(child.stdout, (line) => onLine?.(line));
        }
        splitIntoLines(child.stderr, (line) => onLine?.(line));

        const timeout = timeoutMs
            ? setTimeout(() => {
                  timedOut = true;
                  killChild();
              }, timeoutMs)
            : null;
        const onAbort = () => {
            aborted = true;
            killChild();
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        child.on("error", (error) => {
            clearTimeout(timeout);
            signal?.removeEventListener("abort", onAbort);
            reject(error.code === "ENOENT" ? new Error(`${command} is not installed or not on the PATH`) : error);
        });
        child.on("close", (exitCode) => {
            clearTimeout(timeout);
            signal?.removeEventListener("abort", onAbort);
            resolve({ exitCode, stdout: Buffer.concat(stdoutChunks).toString("utf8"), timedOut, aborted });
        });
    });
}

/** Calls onLine for every line in the stream. Handles \r (used by some progress output) as well as \n. */
function splitIntoLines(stream, onLine) {
    let remainder = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
        const lines = (remainder + chunk).split(/\r\n|\r|\n/);
        remainder = lines.pop();
        for (const line of lines) {
            if (line.trim() !== "") {
                onLine(line);
            }
        }
    });
    stream.on("end", () => {
        if (remainder.trim() !== "") {
            onLine(remainder);
        }
    });
}
