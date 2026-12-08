const test = require("node:test");
const assert = require("node:assert/strict");
const uploads = require("../../schema/posts/uploadedfiles");
const media = require("./momentMedia");
const config = require("../media/config");

const box = (type, ...parts) => {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + parts.reduce((size, part) => size + part.length, 0));
  header.write(type, 4);
  return Buffer.concat([header, ...parts]);
};

function videoHeader(seconds) {
  const movie = Buffer.alloc(20);
  movie.writeUInt32BE(1000, 12);
  movie.writeUInt32BE(seconds * 1000, 16);
  const track = Buffer.alloc(84);
  track.writeUInt32BE(720 * 65536, 76);
  track.writeUInt32BE(1280 * 65536, 80);
  const handler = Buffer.alloc(12);
  handler.write("vide", 8);
  const description = Buffer.alloc(16);
  description.write("avc1", 12);
  return Buffer.concat([
    box("ftyp", Buffer.from("isom")),
    box("moov", box("mvhd", movie),
      box("trak", box("tkhd", track),
        box("mdia", box("hdlr", handler), box("minf", box("stbl", box("stsd", description)))))),
  ]);
}

test("Scene publishing vets the stored duration, size, purpose, and acting identity", async (t) => {
  let seconds = 600;
  const maxBytes = 250 * 1024 * 1024;
  const video = { fileType: "video/mp4", ownerAccount: "a", ownerEntity: "profile", purpose: "scene", status: "ready", size: maxBytes };
  const poster = { ...video, fileType: "image/jpeg", purpose: "scene_poster", size: 100 };
  t.mock.method(uploads, "findOne", (query) => ({ lean: async () =>
    query["fileDetails.data"].$in.includes("https://cdn/poster.jpg") ? poster : video }));
  t.mock.method(media, "fetchRange", async () => videoHeader(seconds));
  t.mock.method(config, "limitFor", async (feature) => feature === "scene"
    ? { maxBytes, maxSeconds: 600 } : { maxBytes: 1024 * 1024 });
  const publish = () => media.vetSceneMedia("https://cdn/scene.mp4", "https://cdn/poster.jpg", "a", "profile");
  assert.deepEqual(await publish(), { durationMs: 600000, width: 720, height: 1280, hasAudioTrack: false, sizeBytes: maxBytes });
  seconds = 602;
  await assert.rejects(publish, /10 minutes/);
  seconds = 600;
  video.size += 1;
  await assert.rejects(publish, /250 MiB/);
  video.size = maxBytes;
  poster.ownerEntity = "another-profile";
  await assert.rejects(publish, /profile/);
  poster.ownerEntity = "profile";
  video.purpose = "post_media";
  await assert.rejects(publish, /uploaded for a Scene/i);
});
