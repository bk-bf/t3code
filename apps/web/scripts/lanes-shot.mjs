import { chromium } from "playwright";

const [url, width, height, out, waitMs = "4000", ...clicks] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: Number(width), height: Number(height) },
  deviceScaleFactor: 2,
});
page.on("pageerror", (error) => console.log("pageerror:", error.message.slice(0, 600)));
page.on("console", (message) => {
  if (message.type() === "error") console.log("console:", message.text().slice(0, 400));
});
await page.goto(url, { waitUntil: "load", timeout: 120_000 });
await page.waitForTimeout(Number(waitMs));
for (const selector of clicks) {
  await page.click(selector, { timeout: 10_000 });
  await page.waitForTimeout(1200);
}
await page.screenshot({ path: out });
await browser.close();
