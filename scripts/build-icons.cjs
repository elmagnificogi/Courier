// Platform packaging for the supplied full-bleed artwork. Run: node scripts/build-icons.cjs
"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");

const root = path.resolve(__dirname, "..");
const source = path.join(root, "docs/images/courier.jpg");
const res = path.join(root, "android/app/src/main/res/drawable-nodpi");

// BMP frames work with WinForms on .NET Framework. Use PNG for the Explorer thumbnail.
async function iconFrame(size) {
  const image = sharp(source).resize(size, size);
  if (size === 256) return image.png().toBuffer();
  const pixels = await image.ensureAlpha().raw().toBuffer();
  const stride = size * 4;
  const maskStride = Math.ceil(size / 32) * 4;
  const dib = Buffer.alloc(40 + (stride + maskStride) * size);
  dib.writeUInt32LE(40, 0);
  dib.writeUInt32LE(size, 4);
  dib.writeUInt32LE(size * 2, 8); // XOR bitmap and 1-bit AND mask
  dib.writeUInt16LE(1, 12);
  dib.writeUInt16LE(32, 14);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * stride + x * 4;
      const j = 40 + (size - 1 - y) * stride + x * 4;
      dib[j] = pixels[i + 2];
      dib[j + 1] = pixels[i + 1];
      dib[j + 2] = pixels[i];
      dib[j + 3] = pixels[i + 3];
    }
  }
  return dib;
}

async function build() {
  const {width, height} = await sharp(source).metadata();
  if (width !== height || width < 288) throw new Error("Expected square Courier artwork of at least 288px.");
  await fs.mkdir(res, {recursive:true});
  await sharp(source).resize(192,192).png().toFile(path.join(res, "courier_logo.png"));
  // Android exposes the central 72 dp of a 108 dp adaptive layer. Keep the
  // entire square in that viewport and bleed its edges into the overscan.
  await sharp(source).resize(288,288)
    .extend({top:72, bottom:72, left:72, right:72, extendWith:"copy"})
    .png().toFile(path.join(res, "courier_adaptive.png"));

  const sizes = [16,20,24,32,40,48,64,96,128,256];
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  const frames = await Promise.all(sizes.map(iconFrame));
  let offset = header.length;
  frames.forEach((frame, i) => {
    const pos = 6 + 16 * i;
    header[pos] = header[pos + 1] = sizes[i] % 256;
    header.writeUInt16LE(1, pos + 4);
    header.writeUInt16LE(32, pos + 6);
    header.writeUInt32LE(frame.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += frame.length;
  });
  await fs.writeFile(path.join(__dirname, "windows/courier.ico"), Buffer.concat([header, ...frames]));
}
build().catch(error => { console.error(error); process.exitCode = 1; });
