import { chromium } from "playwright";

const [base, theme, width, out] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: Number(width), height: 900 },
  deviceScaleFactor: Number(width) < 500 ? 2 : 1,
});
page.on("pageerror", (error) => console.log("pageerror:", error.message.slice(0, 300)));
await page.goto(`${base}?theme=${theme}`, { waitUntil: "load" });
const sections = ["indicator", "lineage", "chat", "phone"];
for (const id of sections) {
  await page.evaluate((target) => document.getElementById(target).scrollIntoView(), id);
  await page.waitForTimeout(9000);
  await page.screenshot({ path: `${out}-${id}.png` });
  if (Number(width) < 500) {
    for (let step = 1; step <= 2; step++) {
      await page.mouse.wheel(0, 800);
      await page.waitForTimeout(7000);
      await page.screenshot({ path: `${out}-${id}-${step}.png` });
    }
  }
}
await browser.close();
