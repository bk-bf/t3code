import { chromium } from "playwright";

const base = process.argv[2];
const out = process.argv[3];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on("pageerror", (error) => console.log("pageerror:", error.message.slice(0, 300)));
const crumb = () =>
  page.evaluate(() => document.querySelector("header")?.innerText.replaceAll("\n", " ").trim());
for (const lineage of ["rows", "switcher"]) {
  await page.goto(`${base}app/lanes-app.html?theme=dark&lineage=${lineage}`, { waitUntil: "load" });
  await page.waitForSelector("[data-lane-row=lane-sweep] button", { timeout: 30_000 });
  console.log(lineage, "start:", await crumb());
  await page.click("[data-lane-row=lane-sweep] button");
  await page.waitForTimeout(2500);
  console.log(lineage, "after lane click:", await crumb());
  await page.screenshot({ path: `${out}-${lineage}-lane.png` });
  if (lineage === "switcher") await page.click("[data-lane-row=lead] button");
  else await page.click("[data-thread-relationships-panel] li button");
  await page.waitForTimeout(2500);
  console.log(lineage, "after main click:", await crumb());
}
await page.goto(`${base}app/lanes-app.html?theme=dark&branch=rail`, { waitUntil: "load" });
await page.waitForSelector("[data-lane-header=lane-worktree]", { timeout: 30_000 });
const frames = () =>
  page.evaluate(() => document.querySelectorAll("[data-lane-frame=lane-worktree]").length);
console.log("merged frames collapsed:", await frames());
await page.click("[data-lane-header=lane-worktree]");
await page.waitForTimeout(1500);
console.log("merged frames expanded:", await frames());
await page.screenshot({ path: `${out}-expanded.png` });
await page.click("[data-lane-header=lane-sweep]");
await page.waitForTimeout(2500);
console.log("after open-lane header click:", await crumb());
await browser.close();
