import { chromium } from "playwright";
const [url, width, height, wait, expression] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: Number(width), height: Number(height) } });
page.on("pageerror", (error) => console.log("pageerror:", error.message.slice(0, 500)));
await page.goto(url, { waitUntil: "load", timeout: 120_000 });
await page.waitForTimeout(Number(wait));
console.log(JSON.stringify(await page.evaluate(expression), null, 1));
await browser.close();
