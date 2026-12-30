import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const root = path.resolve(process.cwd());
const outputDir = path.join(root, "public", "assets", "images");

const assets = [
  { source: "students image.jpeg", output: "students.webp", width: 1920, quality: 82, fit: "cover" },
  { source: "food.jpeg", output: "food.webp", width: 1400, quality: 80, fit: "inside" },
  { source: "food-clean.jpeg", output: "food-clean.webp", width: 1400, quality: 80, fit: "inside" }
];

await fs.mkdir(outputDir, { recursive: true });
for (const asset of assets) {
  const source = path.join(root, asset.source);
  const destination = path.join(outputDir, asset.output);
  await fs.access(source);
  const pipeline = sharp(source, { failOn: "error", limitInputPixels: 80_000_000 }).rotate();
  if (asset.fit === "cover") {
    await pipeline.resize({ width: asset.width, height: 1280, fit: "cover", withoutEnlargement: true })
      .webp({ quality: asset.quality, effort: 5, smartSubsample: true })
      .toFile(destination);
  } else {
    await pipeline.resize({ width: asset.width, withoutEnlargement: true })
      .webp({ quality: asset.quality, effort: 5, smartSubsample: true })
      .toFile(destination);
  }
  const info = await fs.stat(destination);
  process.stdout.write(asset.output + ": " + info.size + " bytes\n");
}
