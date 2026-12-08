/**
 * Vetting a Moment's media at CREATE time (not at upload - /media/uploads
 * stays generic, it takes every kind of file the app sends).
 *
 * Two tiers:
 *
 *  - EVERY moment: its media URL must be one of OUR uploads, made through
 *    /media/uploads by the person creating the moment and confirmed - so a
 *    moment can never point at an arbitrary URL.
 *
 *  - Moments encoded on the device (the app's editor; they carry a poster):
 *    the video must be what every player can stream - an MP4 with its header
 *    first, H.264 video, AAC audio, within the size and length limits - and
 *    the poster a real JPEG/PNG. The video is checked by reading ONLY the
 *    start of the file (a Range request), never by downloading it.
 *
 * Encoded Moments and Scenes share the same streaming format. Their
 * publishing durations are configured independently through /media/config.
 */
const Axios = require("axios");
const UploadedFiles = require("../../schema/posts/uploadedfiles");
const { Mp4HeaderError, locateMoov, parseMoov } = require("./mp4Header");
const mediaConfig = require("../media/config");

const MOMENT_MEDIA_LIMITS = Object.freeze({
  // Encoders round the last frame; a 2:00.4 file is still a 2-minute moment.
  durationToleranceMs: 1_000,
  maxEdge: 1920,
  videoCodecs: ["avc1", "avc3"],
  audioCodecs: ["mp4a"],
  videoTypes: ["video/mp4"],
  posterTypes: ["image/jpeg", "image/png"],
  // How much of the file start is fetched to find the header, and the most a
  // header may be (a 2-minute 30fps video's is ~100KB).
  headBytes: 256 * 1024,
  maxMoovBytes: 4 * 1024 * 1024,
});

class MomentMediaError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
    // What routes/posts' sendCreatePostError shows the client.
    this.publicMessage = message;
  }
}

const decode = (url) => {
  try {
    return decodeURI(String(url));
  } catch {
    return String(url);
  }
};

/**
 * The `files` record for `url`, if it is an upload of `accountID`'s - or a
 * MomentMediaError. Compared decoded, so a client that URI-encoded the name
 * (spaces, non-ASCII) still matches the stored URL.
 */
const assertOwnUpload = async (url, accountID) => {
  if (typeof url !== "string" || !url) throw new MomentMediaError("Missing media");
  const wanted = decode(url);
  const candidates = [...new Set([url, wanted, encodeURI(wanted)])];

  // The upload's record says whose it is (reusables/media/uploads.js).
  const record = await UploadedFiles.findOne({
    version: 2,
    "fileDetails.data": { $in: candidates },
  }).lean();
  if (
    !record ||
    record.ownerAccount !== String(accountID) ||
    (record.status !== "ready" && record.status !== "attached")
  ) {
    throw new MomentMediaError("Media must be uploaded to ChatterLoop first");
  }
  return record;
};

/** Bytes [start, end) of a stored file. Exported so tests can stand it in. */
const fetchRange = async (url, start, end) => {
  const response = await Axios.get(url, {
    responseType: "arraybuffer",
    headers: { Range: `bytes=${start}-${end - 1}` },
    timeout: 10_000,
    validateStatus: (s) => s === 206 || s === 200,
  });
  const buf = Buffer.from(response.data);
  // A server that ignored Range sent the whole file: keep what was asked for.
  return response.status === 200 ? buf.subarray(start, end) : buf;
};

/**
 * The MP4 header of a stored video: { durationMs, tracks }. Rejects anything
 * that is not a streamable (header-first) MP4.
 */
const readVideoHeader = async (url) => {
  const limits = MOMENT_MEDIA_LIMITS;
  const fetch = module.exports.fetchRange;
  try {
    const head = await fetch(url, 0, limits.headBytes);
    const where = locateMoov(head);
    if (!where.moov) {
      throw new MomentMediaError(
        where.mdatFirst
          ? "Video must be streamable (header first)"
          : "Video header not found",
      );
    }
    if (where.moov.size > limits.maxMoovBytes) {
      throw new MomentMediaError("Video header too large");
    }
    if (where.needBytes <= head.length) return parseMoov(head, where.moov.start);
    const moov = await fetch(url, where.moov.start, where.moov.start + where.moov.size);
    return parseMoov(moov, 0);
  } catch (err) {
    if (err instanceof MomentMediaError) throw err;
    if (err instanceof Mp4HeaderError) throw new MomentMediaError(err.message);
    throw new MomentMediaError("Couldn't read the video");
  }
};

/**
 * A device-encoded moment's video: our upload, an MP4 with H.264 (+ AAC when
 * it has sound), within the limits. Returns what the server trusts about it -
 * the duration and size READ FROM THE FILE, not what the client claimed.
 */
const durationLabel = (seconds) => {
  if (seconds % 60 !== 0) return seconds + " seconds";
  const minutes = seconds / 60;
  return minutes === 1 ? "1 minute" : minutes + " minutes";
};

const vetVideo = async (url, record, feature, publishingLimit) => {
  const limits = MOMENT_MEDIA_LIMITS;
  if (!limits.videoTypes.includes(String(record.fileType))) {
    throw new MomentMediaError("Video must be an MP4");
  }
  const header = await readVideoHeader(url);
  const video = header.tracks.find((t) => t.handler === "vide");
  const audio = header.tracks.find((t) => t.handler === "soun");
  if (!video || !limits.videoCodecs.includes(video.codec)) {
    throw new MomentMediaError("Video must be H.264");
  }
  if (audio && !limits.audioCodecs.includes(audio.codec)) {
    throw new MomentMediaError("Audio must be AAC");
  }
  if (!video.width || !video.height || Math.max(video.width, video.height) > limits.maxEdge) {
    throw new MomentMediaError("Video size not supported");
  }
  const maxDurationMs = publishingLimit.maxSeconds * 1000;
  if (header.durationMs > maxDurationMs + limits.durationToleranceMs) {
    throw new MomentMediaError("A " + feature + " can be at most " + durationLabel(publishingLimit.maxSeconds));
  }
  return {
    durationMs: Math.min(header.durationMs, maxDurationMs),
    width: video.width,
    height: video.height,
    hasAudioTrack: !!audio,
  };
};

const vetEncodedVideo = async (url, accountID) => {
  const record = await assertOwnUpload(url, accountID);
  return vetVideo(url, record, "moment", await mediaConfig.limitFor("moment"));
};

/** A device-encoded moment's poster: our upload, a real JPEG/PNG. */
const assertPosterType = (record) => {
  // fileType was sniffed from the bytes when the upload was confirmed
  // (reusables/media/uploads.js), not taken from the file name.
  if (!MOMENT_MEDIA_LIMITS.posterTypes.includes(String(record.fileType))) {
    throw new MomentMediaError("Poster must be a JPEG or PNG image");
  }
};

const vetPoster = async (url, accountID) => assertPosterType(await assertOwnUpload(url, accountID));

const vetSceneMedia = async (videoUrl, posterUrl, accountID, entityID) => {
  const findUpload = async (url, purpose) => {
    const [record, limit] = await Promise.all([
      assertOwnUpload(url, accountID),
      mediaConfig.limitFor(purpose),
    ]);
    if (record.ownerEntity !== String(entityID)) {
      throw new MomentMediaError("Use media uploaded with this profile");
    }
    if (record.purpose !== purpose) {
      throw new MomentMediaError("Media must be uploaded for a Scene");
    }
    if (!Number.isSafeInteger(record.size) || record.size <= 0 || record.size > limit.maxBytes) {
      throw new MomentMediaError("Scene media can be at most " + limit.maxBytes / 1024 ** 2 + " MiB");
    }
    return { record, limit };
  };
  const [video, poster] = await Promise.all([
    findUpload(videoUrl, "scene"),
    findUpload(posterUrl, "scene_poster"),
  ]);
  assertPosterType(poster.record);
  const validated = await vetVideo(videoUrl, video.record, "scene", video.limit);
  if (validated.durationMs <= 0) throw new MomentMediaError("A Scene needs a video with a valid duration");
  return { ...validated, sizeBytes: video.record.size };
};

module.exports = {
  MOMENT_MEDIA_LIMITS,
  MomentMediaError,
  assertOwnUpload,
  fetchRange,
  readVideoHeader,
  vetEncodedVideo,
  vetSceneMedia,
  vetPoster,
};
