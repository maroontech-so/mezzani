import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.join(root, "public", "assets", "images");

const jobs = [
  {
    source: "students image.jpeg",
    target: "students-hero.webp",
    width: 1920,
    height: 1280,
    quality: 78
  },
  {
    source: "students image.jpeg",
    target: "students-hero-mobile.webp",
    width: 900,
    height: 1125,
    quality: 74,
    fit: "cover"
  },
  {
    source: "food.jpeg",
    target: "food.webp",
    width: 960,
    height: 720,
    quality: 72
  },
  {
    source: "food-clean.jpeg",
    target: "food-clean.webp",
    width: 960,
    height: 720,
    quality: 72
  }
];

await fs.mkdir(outputDir, { recursive: true });

for (const job of jobs) {
  const sourcePath = path.join(root, job.source);
  const targetPath = path.join(outputDir, job.target);
  let sourceStat;
  let targetStat;

  try {
    sourceStat = await fs.stat(sourcePath);
  } catch (error) {
    if (error.code === "ENOENT") {
      try {
        await fs.access(targetPath);
        continue;
      } catch {
        throw new Error("Missing source image and optimized output: " + job.source);
      }
    }
    throw error;
  }

  try {
    targetStat = await fs.stat(targetPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  if (targetStat && targetStat.mtimeMs >= sourceStat.mtimeMs) continue;

  await sharp(sourcePath, { failOn: "error" })
    .rotate()
    .resize({ width: job.width, height: job.height, fit: job.fit || "inside", position: "attention", withoutEnlargement: true })
    .webp({ quality: job.quality, effort: 5, smartSubsample: true })
    .toFile(targetPath);

  const optimizedStat = await fs.stat(targetPath);
  console.log("Optimized " + job.source + " -> " + job.target + " (" + Math.round(optimizedStat.size / 1024) + " KB)");
}
