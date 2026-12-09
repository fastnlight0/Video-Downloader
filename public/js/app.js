const elements = {
    statusMessage: document.getElementById("status-message"),
    downloadProgress: document.getElementById("download-progress"),
    progressBar: document.getElementById("progress-bar"),
    progressLabel: document.getElementById("progress-label"),
    logOutput: document.getElementById("log-output"),
    finishedActions: document.getElementById("finished-actions"),
    downloadAgainLink: document.getElementById("download-again-link"),
    newDownloadButton: document.getElementById("new-download-button"),
    cancelButton: document.getElementById("cancel-button"),
    downloadForm: document.getElementById("download-form"),
    urlInput: document.getElementById("url-input"),
    audioOnlyButton: document.getElementById("audio-only-button"),
    advancedOptionsToggle: document.getElementById("advanced-options-toggle"),
    advancedOptions: document.getElementById("advanced-options"),
    customStartInput: document.getElementById("custom-start-input"),
    customEndInput: document.getElementById("custom-end-input"),
    customFileTypeSelect: document.getElementById("custom-file-type-select"),
    customFormatInput: document.getElementById("custom-format-input"),
    listFormatsButton: document.getElementById("list-formats-button"),
    timeFormatHint: document.getElementById("time-format-hint"),
    formatsTableHint: document.getElementById("formats-table-hint"),
    formatsTable: document.getElementById("formats-table"),
    appleWarning: document.getElementById("apple-warning"),
    appleWarningMessage: document.getElementById("apple-warning-message"),
    downloadAnywayOption: document.getElementById("download-anyway-option"),
    downloadAnywayButton: document.getElementById("download-anyway-button"),
    downloadAnywayHint: document.getElementById("download-anyway-hint"),
    convertToH264Option: document.getElementById("convert-to-h264-option"),
    convertToH264Button: document.getElementById("convert-to-h264-button"),
    convertToH264Hint: document.getElementById("convert-to-h264-hint"),
    downloadH264Option: document.getElementById("download-h264-option"),
    downloadH264Button: document.getElementById("download-h264-button"),
    downloadH264Hint: document.getElementById("download-h264-hint"),
};

/** HH:MM:SS, MM:SS, or SS */
const TIMESTAMP_PATTERN = /^\d{1,5}(:\d{1,2}){0,2}$/;

/** If the live event stream is down, the state is also checked this often as a fallback. */
const STATUS_POLL_INTERVAL_MS = 10_000;

/** QuickTime and the iOS Files app can't play some codecs (VP9 in particular), so Apple users get a warning. */
const IS_APPLE_DEVICE = detectAppleDevice();

/** File types that get the Apple compatibility check. (webm and mkv don't open in QuickTime whatever the codec.) */
const APPLE_CHECKED_FILE_TYPES = ["auto", "original", "mp4", "mov"];

/**
 * The download currently being shown on the page, or null.
 * @type {{id: string, eventSource: EventSource, pollTimer: number, fileDelivered: boolean} | null}
 */
let currentDownload = null;

/**
 * Set when the video won't play on the current device. Contains the versions the user can choose between,
 * and the job that produced each one, so switching back to a version that's already been made doesn't redo the work.
 * @type {{request: object, videoCodec: string, videoHeight: number|null, h264MaxHeight: number|null,
 *         jobIds: {original?: string, h264?: string, converted?: string}, requestInFlight: boolean} | null}
 */
let versionChoice = null;

/** The request body of the last download started from the form. */
let lastDownloadRequest = null;

// ---------- Advanced options ----------

elements.advancedOptionsToggle.addEventListener("click", () => {
    setAdvancedOptionsOpen(elements.advancedOptions.hidden);
});

function setAdvancedOptionsOpen(open) {
    elements.advancedOptions.hidden = !open;
    elements.advancedOptionsToggle.setAttribute("aria-expanded", String(open));
}

/** Enables a custom-value input only while its "Custom" radio button is selected. */
function linkRadioGroupToInput(radioGroupName, input) {
    for (const radio of document.querySelectorAll(`input[name="${radioGroupName}"]`)) {
        radio.addEventListener("change", () => {
            input.disabled = getSelectedValue(radioGroupName) !== "custom";
            updateTimeInputValidity();
        });
    }
}
linkRadioGroupToInput("startTimeMode", elements.customStartInput);
linkRadioGroupToInput("endTimeMode", elements.customEndInput);
linkRadioGroupToInput("fileTypeMode", elements.customFileTypeSelect);
linkRadioGroupToInput("formatMode", elements.customFormatInput);

function getSelectedValue(radioGroupName) {
    return document.querySelector(`input[name="${radioGroupName}"]:checked`).value;
}

function selectRadio(radioGroupName, value) {
    const radio = document.querySelector(`input[name="${radioGroupName}"][value="${value}"]`);
    radio.checked = true;
    radio.dispatchEvent(new Event("change"));
}

elements.customStartInput.addEventListener("input", updateTimeInputValidity);
elements.customEndInput.addEventListener("input", updateTimeInputValidity);

/** Highlights custom time inputs that aren't in a valid format. Returns true if both are fine. */
function updateTimeInputValidity() {
    let allValid = true;
    for (const input of [elements.customStartInput, elements.customEndInput]) {
        const isValid = input.disabled || input.value.trim() === "" || TIMESTAMP_PATTERN.test(input.value.trim());
        input.classList.toggle("invalid", !isValid);
        allValid &&= isValid;
    }
    elements.timeFormatHint.hidden = allValid;
    return allValid;
}

/**
 * Reads the advanced options into the shape POST /api/downloads expects.
 * Throws an Error with a user-facing message if something is invalid.
 */
function readDownloadOptions() {
    const options = {};

    for (const [radioGroupName, input, optionName, label] of [
        ["startTimeMode", elements.customStartInput, "startTime", "start time"],
        ["endTimeMode", elements.customEndInput, "endTime", "end time"],
    ]) {
        if (getSelectedValue(radioGroupName) === "custom") {
            const value = input.value.trim();
            if (!TIMESTAMP_PATTERN.test(value)) {
                updateTimeInputValidity();
                throw new Error(`Please enter a valid custom ${label} (HH:MM:SS, MM:SS, or SS).`);
            }
            options[optionName] = value;
        }
    }

    const fileTypeMode = getSelectedValue("fileTypeMode");
    options.fileType = fileTypeMode === "custom" ? elements.customFileTypeSelect.value : fileTypeMode;

    if (getSelectedValue("formatMode") === "custom") {
        const format = elements.customFormatInput.value.trim();
        if (format === "") {
            throw new Error("Please enter a custom format, or choose one from the list.");
        }
        options.format = format;
    }
    return options;
}

/** Adds https:// if the user left out the scheme */
function readUrl() {
    const url = elements.urlInput.value.trim();
    if (url === "") {
        throw new Error("Please enter a URL.");
    }
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
}

// ---------- Page states ----------

/** Shows the form, optionally with a message (e.g. an error from the last attempt). */
function showForm(message = "Enter URL below:", { isError = false } = {}) {
    setStatusMessage(message, { isError });
    elements.downloadForm.hidden = false;
    elements.cancelButton.hidden = true;
    elements.downloadProgress.hidden = true;
    elements.finishedActions.hidden = true;
    elements.appleWarning.hidden = true;
}

/** Hides the form while something is in progress. */
function showWorking(message) {
    setStatusMessage(message);
    elements.downloadForm.hidden = true;
    elements.finishedActions.hidden = true;
    elements.appleWarning.hidden = true;
    elements.formatsTable.hidden = true;
    elements.formatsTableHint.hidden = true;
    setAdvancedOptionsOpen(false);
}

function setStatusMessage(message, { isError = false } = {}) {
    elements.statusMessage.textContent = message;
    elements.statusMessage.classList.toggle("error", isError);
}

// ---------- Downloading ----------

elements.downloadForm.addEventListener("submit", (event) => {
    event.preventDefault();
    startDownload({ audioOnly: event.submitter === elements.audioOnlyButton });
});

async function startDownload({ audioOnly }) {
    let requestBody;
    try {
        requestBody = { url: readUrl(), audioOnly, ...readDownloadOptions() };
    } catch (error) {
        setStatusMessage(error.message, { isError: true });
        return;
    }
    lastDownloadRequest = requestBody;
    versionChoice = null;

    showWorking(audioOnly ? "Starting audio only download..." : "Starting download...");
    elements.logOutput.textContent = "";
    elements.logOutput.hidden = false;

    try {
        if (IS_APPLE_DEVICE && !requestBody.audioOnly && APPLE_CHECKED_FILE_TYPES.includes(requestBody.fileType)) {
            // Find out what the download would produce first, so the user can choose before anything is downloaded.
            setStatusMessage("Checking video...");
            const videoInfo = await requestJson("/api/video-info", { method: "POST", body: requestBody });
            if (videoInfo.selectedFormat && !videoInfo.selectedFormat.playsOnAppleDevices) {
                versionChoice = createVersionChoice(requestBody, {
                    videoCodec: videoInfo.selectedFormat.videoCodec,
                    videoHeight: videoInfo.selectedFormat.videoHeight,
                    h264MaxHeight: videoInfo.h264MaxHeight,
                });
                elements.logOutput.hidden = true;
                showVersionChoices();
                return;
            }
        }
        const job = await requestJson("/api/downloads", { method: "POST", body: requestBody });
        watchDownload(job.id);
        renderDownloadState(job);
    } catch (error) {
        elements.logOutput.hidden = true;
        showForm(error.message, { isError: true });
    }
}

/** Subscribes to live updates for a download, with polling as a fallback. */
function watchDownload(jobId) {
    stopWatchingDownload();
    const eventSource = new EventSource(`/api/downloads/${jobId}/events`);
    currentDownload = { id: jobId, eventSource, pollTimer: null, fileDelivered: false };

    // Sent first on every (re)connection, so nothing is missed if the connection drops.
    eventSource.addEventListener("snapshot", (event) => {
        const job = JSON.parse(event.data);
        replaceLogLines(job.logs);
        renderDownloadState(job);
    });
    eventSource.addEventListener("state", (event) => renderDownloadState(JSON.parse(event.data)));
    eventSource.addEventListener("log", (event) => appendLogLine(JSON.parse(event.data).line));
    eventSource.addEventListener("error", () => {
        // EventSource reconnects by itself unless the server refused the connection outright.
        if (eventSource.readyState === EventSource.CLOSED) {
            checkDownloadStatus(jobId);
        }
    });

    currentDownload.pollTimer = setInterval(() => checkDownloadStatus(jobId), STATUS_POLL_INTERVAL_MS);
}

function stopWatchingDownload() {
    if (currentDownload) {
        currentDownload.eventSource.close();
        clearInterval(currentDownload.pollTimer);
    }
}

async function checkDownloadStatus(jobId) {
    try {
        const job = await requestJson(`/api/downloads/${jobId}`);
        replaceLogLines(job.logs);
        renderDownloadState(job);
    } catch (error) {
        if (currentDownload?.id === jobId && error.status === 404) {
            stopWatchingDownload();
            currentDownload = null;
            showForm("This download no longer exists (the server may have restarted). Please try again.", {
                isError: true,
            });
        }
    }
}

function renderDownloadState(job) {
    if (currentDownload?.id !== job.id) {
        return; // An update for a download no longer being shown
    }
    elements.cancelButton.hidden = ["done", "error", "cancelled"].includes(job.status);
    // Conversions (re-encodes) also report progress while "processing".
    const showProgress = job.status === "downloading" || (job.status === "processing" && job.progress !== null);
    elements.downloadProgress.hidden = !showProgress;

    switch (job.status) {
        case "queued":
            setStatusMessage(
                `You are #${job.queuePosition} in line. Your download will start automatically. Please keep this page open.`
            );
            break;
        case "starting":
            setStatusMessage("Looking up video...");
            break;
        case "downloading":
            setStatusMessage(describeVideo(job));
            renderProgress(job.progress);
            break;
        case "processing":
            setStatusMessage(
                `Converting ${job.title ?? "file"}${job.kind === "reencode" || job.progress?.status === "converting" ? " to H.264" : ""}. This may take a while...`
            );
            if (job.progress) {
                renderProgress(job.progress);
            }
            break;
        case "done":
            finishDownload(job);
            break;
        case "error":
            stopWatchingDownload();
            currentDownload = null;
            showFormOrVersionChoices(job.error ?? "An error occurred. See below for more information.", { isError: true });
            break;
        case "cancelled":
            stopWatchingDownload();
            currentDownload = null;
            showFormOrVersionChoices("Download cancelled.");
            break;
    }
}

function finishDownload(job) {
    stopWatchingDownload();
    elements.downloadAgainLink.href = `/api/downloads/${job.id}/file`;
    if (currentDownload.fileDelivered) {
        return;
    }
    // The codec couldn't be predicted before downloading (some sites don't say), so the warning comes now instead.
    if (IS_APPLE_DEVICE && !job.playsOnAppleDevices && !versionChoice) {
        versionChoice = createVersionChoice(lastDownloadRequest, {
            videoCodec: job.videoCodec,
            videoHeight: job.videoHeight,
            h264MaxHeight: job.h264DownloadMaxHeight,
        });
        versionChoice.jobIds.original = job.id;
        showVersionChoices({ statusMessage: "Download complete, but it might not play on this device." });
        return;
    }

    currentDownload.fileDelivered = true;
    setStatusMessage("Download complete! Your file should start downloading now.");
    // The server sends the file as an attachment, so this downloads it without leaving the page.
    elements.downloadAgainLink.click();
    if (versionChoice) {
        showVersionChoices({ deliveredVersion: job.version }); // Let them switch to another version.
    } else {
        elements.finishedActions.hidden = false;
        elements.downloadAgainLink.hidden = false;
    }
}

function showFormOrVersionChoices(message, { isError = false } = {}) {
    if (versionChoice) {
        showVersionChoices({ statusMessage: message, isError });
    } else {
        showForm(message, { isError });
    }
}

// ---------- Apple compatibility ----------

function createVersionChoice(request, { videoCodec, videoHeight, h264MaxHeight }) {
    return { request, videoCodec, videoHeight, h264MaxHeight, jobIds: {}, requestInFlight: false };
}

/**
 * Shows the versions the user can pick between: before downloading (with a warning), or after a version has been
 * delivered (to switch to another one).
 *
 * @param {object} [options]
 * @param {string} [options.deliveredVersion] The version that was just delivered; it's left out of the options.
 * @param {string} [options.statusMessage]
 * @param {boolean} [options.isError]
 */
function showVersionChoices({ deliveredVersion, statusMessage, isError = false } = {}) {
    const { videoCodec, videoHeight, h264MaxHeight } = versionChoice;
    const codecName = videoCodec.toUpperCase();
    const codecProblem =
        videoCodec === "av1"
            ? "uses the AV1 codec, which can only play on recent Apple devices " +
            "(Macs with an M3 chip or newer, iPhone 15 Pro or newer), " +
            "or using third-party apps (like IINA or VLC). It should still work with most software (e.g. editing apps)."
            : `uses the ${codecName} codec, which cannot be played on Apple devices without third-party apps (like IINA or VLC). It should still work with most software (e.g. editing apps).`;
            
    if (statusMessage || !deliveredVersion) {
        setStatusMessage(statusMessage ?? "Heads up: this video might not play on this device.", { isError });
    }
    elements.appleWarningMessage.textContent = deliveredVersion
        ? `Want a different version? The original video ${codecProblem}`
        : `This video ${codecProblem}`;

    const resolution = videoHeight ? `${videoHeight}p` : "full quality";
    elements.downloadAnywayButton.textContent = deliveredVersion ? "Download original" : "Download anyway";
    elements.downloadAnywayHint.textContent = `${codecName}, ${resolution}. Works in third-party apps like IINA, VLC, and editing software.`;
    elements.convertToH264Hint.textContent = `Keeps the ${resolution} quality, but can take a while for long or high-resolution videos.`;
    elements.downloadH264Hint.textContent = `Much faster. Downloads the site's H.264 version, up to ${h264MaxHeight}p.`;

    elements.downloadAnywayOption.hidden = deliveredVersion === "original";
    elements.convertToH264Option.hidden = deliveredVersion === "converted";
    // Only offered if the site has an H.264 version of the video.
    elements.downloadH264Option.hidden = deliveredVersion === "h264" || h264MaxHeight === null;

    elements.downloadForm.hidden = true;
    elements.cancelButton.hidden = true;
    elements.downloadProgress.hidden = true;
    elements.appleWarning.hidden = false;
    elements.finishedActions.hidden = false;
    elements.downloadAgainLink.hidden = !deliveredVersion;
}

elements.downloadAnywayButton.addEventListener("click", () => chooseVersion("original"));
elements.convertToH264Button.addEventListener("click", () => chooseVersion("converted"));
elements.downloadH264Button.addEventListener("click", () => chooseVersion("h264"));

/** Starts (or reuses) the job that produces the chosen version, and delivers its file when it's ready. */
async function chooseVersion(version) {
    // Guards against a double click sending two requests.
    if (!versionChoice || versionChoice.requestInFlight) {
        return;
    }
    versionChoice.requestInFlight = true;
    showWorking(version === "converted" ? "Starting conversion..." : "Starting download...");
    elements.logOutput.hidden = false;
    try {
        const job = await getOrCreateVersionJob(version);
        versionChoice.jobIds[version] = job.id;
        watchDownload(job.id);
        renderDownloadState(job);
    } catch (error) {
        showVersionChoices({ statusMessage: error.message, isError: true });
    } finally {
        versionChoice.requestInFlight = false;
    }
}

async function getOrCreateVersionJob(version) {
    // Already made (or being made)? Then just use it.
    const existingJobId = versionChoice.jobIds[version];
    if (existingJobId) {
        try {
            const job = await requestJson(`/api/downloads/${existingJobId}`);
            if (job.status !== "error" && job.status !== "cancelled") {
                return job;
            }
        } catch (error) {
            if (error.status !== 404) {
                throw error; // 404 means it expired; make it again below.
            }
        }
    }
    // If the original is already on the server, convert that instead of downloading the video again.
    const originalJobId = versionChoice.jobIds.original;
    if (version === "converted" && originalJobId) {
        try {
            return await requestJson(`/api/downloads/${originalJobId}/convert`, { method: "POST", body: {} });
        } catch (error) {
            if (error.status !== 404 && error.status !== 409) {
                throw error; // 404/409: the original expired or isn't finished; download and convert from scratch.
            }
        }
    }
    return requestJson("/api/downloads", { method: "POST", body: { ...versionChoice.request, version } });
}

/** Macs, iPhones and iPads. (iPads report themselves as Macs, so they're covered by "Macintosh".) */
function detectAppleDevice() {
    const platform = navigator.userAgentData?.platform ?? navigator.platform ?? "";
    return /^(mac|iphone|ipad|ipod)/i.test(platform) || /Macintosh|iPhone|iPad|iPod/.test(navigator.userAgent);
}

function describeVideo(job) {
    const parts = [job.channel, job.durationSeconds !== null ? formatDuration(job.durationSeconds) : null, job.title];
    return parts.filter(Boolean).join(" - ") || "Downloading...";
}

function renderProgress(progress) {
    if (!progress) {
        elements.progressBar.style.width = "0%";
        elements.progressLabel.textContent = "Starting...";
        return;
    }
    const details = [];
    if (progress.percent !== null) {
        details.push(`${progress.percent.toFixed(1)}%`);
    } else if (progress.downloadedBytes !== null) {
        details.push(formatBytes(progress.downloadedBytes));
    }
    if (progress.bytesPerSecond) {
        details.push(`${formatBytes(progress.bytesPerSecond)}/s`);
    }
    if (progress.etaSeconds !== null && progress.status !== "finished") {
        details.push(`${formatDuration(progress.etaSeconds)} left`);
    }
    elements.progressBar.style.width = `${progress.percent ?? 0}%`;
    elements.progressLabel.textContent = details.join(" · ");
}

elements.cancelButton.addEventListener("click", async () => {
    if (!currentDownload) {
        return;
    }
    const jobId = currentDownload.id;
    stopWatchingDownload();
    currentDownload = null;
    if (versionChoice) {
        delete versionChoice.jobIds[Object.keys(versionChoice.jobIds).find((version) => versionChoice.jobIds[version] === jobId)];
    }
    showFormOrVersionChoices("Download cancelled.");
    await fetch(`/api/downloads/${jobId}`, { method: "DELETE" }).catch(() => {});
});

elements.newDownloadButton.addEventListener("click", () => {
    // The files have been delivered, so let the server delete them now rather than waiting for them to expire.
    const jobIds = new Set([currentDownload?.id, ...Object.values(versionChoice?.jobIds ?? {})].filter(Boolean));
    for (const jobId of jobIds) {
        fetch(`/api/downloads/${jobId}`, { method: "DELETE" }).catch(() => {});
    }
    stopWatchingDownload();
    currentDownload = null;
    versionChoice = null;
    elements.logOutput.hidden = true;
    elements.urlInput.value = "";
    showForm();
});

// ---------- Logs ----------

function replaceLogLines(lines) {
    elements.logOutput.textContent = lines.join("\n");
    scrollLogToBottom();
}

function appendLogLine(line) {
    const wasScrolledToBottom =
        elements.logOutput.scrollHeight - elements.logOutput.scrollTop - elements.logOutput.clientHeight < 20;
    elements.logOutput.textContent += (elements.logOutput.textContent ? "\n" : "") + line;
    if (wasScrolledToBottom) {
        scrollLogToBottom();
    }
}

function scrollLogToBottom() {
    elements.logOutput.scrollTop = elements.logOutput.scrollHeight;
}

// ---------- Format list ----------

elements.listFormatsButton.addEventListener("click", async () => {
    let url;
    try {
        url = readUrl();
    } catch (error) {
        setStatusMessage(error.message, { isError: true });
        return;
    }
    elements.listFormatsButton.disabled = true;
    setStatusMessage("Fetching available formats...");
    try {
        const videoInfo = await requestJson("/api/video-info", { method: "POST", body: { url } });
        if (videoInfo.isPlaylist) {
            throw new Error("That URL is a playlist. Please use the URL of a single video.");
        }
        buildFormatsTable(videoInfo.formats);
        setStatusMessage(describeVideo({ ...videoInfo, durationSeconds: videoInfo.durationSeconds ?? null }));
    } catch (error) {
        setStatusMessage(error.message, { isError: true });
    } finally {
        elements.listFormatsButton.disabled = false;
    }
});

const FORMAT_TABLE_COLUMNS = [
    ["ID", (format) => format.id],
    ["Resolution", (format) => format.resolution],
    ["Note", (format) => format.note],
    ["Ext", (format) => format.extension],
    ["FPS", (format) => format.fps],
    ["Video codec", (format) => (format.videoCodec === "none" ? "" : format.videoCodec)],
    ["Audio codec", (format) => (format.audioCodec === "none" ? "" : format.audioCodec)],
    ["Size", (format) => (format.fileSize ? formatBytes(format.fileSize) : "")],
];

function buildFormatsTable(formats) {
    const tableHead = document.createElement("thead");
    const headerRow = tableHead.insertRow();
    for (const [heading] of FORMAT_TABLE_COLUMNS) {
        const headerCell = document.createElement("th");
        headerCell.textContent = heading;
        headerRow.appendChild(headerCell);
    }

    const tableBody = document.createElement("tbody");
    for (const format of formats) {
        const row = tableBody.insertRow();
        for (const [, getCellValue] of FORMAT_TABLE_COLUMNS) {
            row.insertCell().textContent = getCellValue(format) ?? "";
        }
        row.addEventListener("click", () => {
            selectRadio("formatMode", "custom");
            elements.customFormatInput.value = format.id;
        });
    }

    elements.formatsTable.replaceChildren(tableHead, tableBody);
    elements.formatsTable.hidden = false;
    elements.formatsTableHint.hidden = false;
    setAdvancedOptionsOpen(true);
}

// ---------- Helpers ----------

/** fetch() wrapper for the JSON API. Throws an Error with the server's message (and .status) on failure. */
async function requestJson(url, { method = "GET", body } = {}) {
    const response = await fetch(url, {
        method,
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(data.error ?? `Request failed (${response.status}).`);
        error.status = response.status;
        throw error;
    }
    return data;
}

function formatDuration(totalSeconds) {
    totalSeconds = Math.round(totalSeconds);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const pad = (number) => String(number).padStart(2, "0");
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

function formatBytes(bytes) {
    const units = ["B", "KB", "MB", "GB"];
    let unitIndex = 0;
    while (bytes >= 1024 && unitIndex < units.length - 1) {
        bytes /= 1024;
        unitIndex++;
    }
    return `${bytes.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}
