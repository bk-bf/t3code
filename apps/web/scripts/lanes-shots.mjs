import { chromium } from "playwright";

const jobs = JSON.parse(process.argv[2]);
const browser = await chromium.launch();
await Promise.all(
  jobs.map(async ({ url, width, height, out, clicks = [], wait = 9000, clip, scale = 2 }) => {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale });
    page.on("pageerror", (error) => console.log(out, "pageerror:", error.message.slice(0, 500)));
    await page.goto(url, { waitUntil: "load", timeout: 120_000 });
    await page.waitForTimeout(wait);
    for (const selector of clicks) {
      await page.click(selector, { timeout: 10_000 });
      await page.waitForTimeout(1500);
    }
    await page.screenshot({ path: out, ...(clip ? { clip } : {}) });
    await page.close();
  }),
);
await browser.close();
