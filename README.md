# Video downloader

## Description

This is a simple video downloader that can download videos from YouTube and other sites using [yt-dlp](https://github.com/yt-dlp/yt-dlp). It has a simple, user friendly front end to allow for easy use, and includes common options, like start/end times, file type options, and formats.

## Dependencies

You need:

- [Node.js](https://nodejs.org/) 18.18 or newer
- [yt-dlp](https://github.com/yt-dlp/yt-dlp)
- [FFmpeg](https://ffmpeg.org/)

yt-dlp and FFmpeg must be installed and available on your `PATH`.

## Installation & Running

Clone this repo, then install the npm dependencies:

```shell
git clone https://github.com/fastnlight0/Video-Downloader
cd Video-Downloader
npm install
```

Then start the server:

```shell
npm start
```

The site is available at http://localhost:3000.

## Configuration

Settings are changed with environment variables, for example:

```shell
PORT=8080 MAX_CONCURRENT_DOWNLOADS=2 npm start
```

| Variable                   | Default | Description                                                                                                                                                      |
| -------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                     | `3000`  | Port the server listens on.                                                                                                                                      |
| `MAX_CONCURRENT_DOWNLOADS` | `1`     | How many downloads run at the same time. Other requests wait in the queue. Raising this lets more people download at once, but each download gets less bandwidth/CPU. |
| `MAX_QUEUE_LENGTH`         | `20`    | How many requests can wait in the queue before new ones are turned away.                                                                                         |
| `MAX_FILESIZE_MB`          | `2048`  | Largest file that will be downloaded, in megabytes.                                                                                                              |
| `MAX_DURATION_SECONDS`     | `10800` | Longest video that can be downloaded, in seconds (default 3 hours).                                                                                                          |
| `FINISHED_JOB_TTL_MINUTES` | `15`    | How long a finished download stays available (for "Download again") before it's deleted, in minutes.                                                                        |
| `JOB_TIMEOUT_MINUTES`      | `60`    | A download that takes longer than this is stopped.                                                                                                               |
| `ALLOW_PRIVATE_URLS`       | `false` | Allow URLs pointing at private/local network addresses. Leave this off unless you're testing locally; it stops users from making the server fetch internal pages. |

## API

All endpoints are under `/api` and use JSON.

| Method   | Path                         | Description                                                                                                                                                                                                |
| -------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/api/video-info`            | Body: same as `/api/downloads` (only `url` is required). Returns the title, channel, duration, available formats, and `selectedFormat`: the video codec and height the download would produce. Downloads nothing. |
| `POST`   | `/api/downloads`             | Body: `{ "url", "audioOnly"?, "startTime"?, "endTime"?, "fileType"?, "format"?, "version"? }`. Queues a download and returns its state, including its `id`.                                                 |
| `GET`    | `/api/downloads/:id`         | Current state of a download, including its logs.                                                                                                                                                           |
| `GET`    | `/api/downloads/:id/events`  | Server-sent events: `snapshot` (full state, sent first), then `state` and `log` updates.                                                                                                                   |
| `GET`    | `/api/downloads/:id/file`    | The finished file.                                                                                                                                                                                         |
| `POST`   | `/api/downloads/:id/convert` | Queues a copy of a finished download re-encoded to H.264, reusing the downloaded file.                                                                                                                     |
| `DELETE` | `/api/downloads/:id`         | Cancels a download and deletes its files.                                                                                                                                                                  |

`fileType` is `auto` (default: the highest quality available, as mp4 for video or m4a for audio), `original`, or one of `mp4`, `mkv`, `webm`, `mov`, `mp3`, `m4a`, `opus`, `flac`, `wav`. Times are in `HH:MM:SS`, `MM:SS` or `SS` format.

`version` exists because Apple devices can't natively play VP9 (and older devices can't play AV1), which sites like YouTube use for their highest qualities. It is `original` (default), `h264` (the site's own H.264 version: fast, but on YouTube at most 1080p) or `converted` (the original, re-encoded to H.264 if needed: full quality, but slow). On Apple devices the site checks the codec with `/api/video-info` before downloading and lets the user choose.

## License

This project is licenced under the MIT Licence. See `LICENCE.txt` for more information
