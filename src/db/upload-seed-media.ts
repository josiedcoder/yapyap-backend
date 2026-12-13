import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";
import { headObject, putObject } from "../storage.js";

// Uploads the app's demo photos and clips to the bucket under <prefix>seed/, where the
// seed's people, lives, stories and houses point. Skips files already there.
//   npm run seed:media [-- /path/to/mobile/assets]

const assets = process.argv[2] ?? join(import.meta.dirname, "../../../mobile/assets");
const folders = { avatars: "demo/avatars", photos: "demo/photos", posters: "demo/posters", videos: "demo/videos", scenes: "images/scenes" };
const types: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", mp4: "video/mp4" };

if (config.STORAGE_DRIVER === "disk") {
  console.log("Disk storage serves seed media from seed-media/ in the repo; nothing to upload.");
  process.exit(0);
}
let uploaded = 0;
for (const [name, dir] of Object.entries(folders)) {
  for (const file of readdirSync(join(assets, dir))) {
    const ext = file.split(".").pop()!.toLowerCase();
    if (!types[ext]) continue;
    const key = `${config.S3_PREFIX}seed/${name}/${file}`;
    if (await headObject(key)) continue;
    await putObject(key, readFileSync(join(assets, dir, file)), types[ext]);
    uploaded++;
  }
}
console.log(`Uploaded ${uploaded} files to ${config.S3_PREFIX}seed/.`);
