import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const [base, directory] = process.argv.slice(2);
const assets = join(directory, "app", "assets");
const used = new Set();
const browser = await chromium.launch();

async function visit(query, viewport, actions = []) {
  const page = await browser.newPage({ viewport });
  page.on("request", (request) => {
    const match = /\/app\/assets\/([^?#]+)/.exec(request.url());
    if (match) used.add(decodeURIComponent(match[1]));
  });
  await page.goto(`${base}app/lanes-app.html?${query}`, { waitUntil: "load" });
  await page.waitForSelector("[data-timeline-row-id]", { timeout: 60_000 });
  await page.waitForTimeout(4000);
  for (const selector of actions) {
    await page.click(selector, { timeout: 15_000 });
    await page.waitForTimeout(2500);
  }
  await page.mouse.move(viewport.width / 2, viewport.height / 2);
  await page.mouse.wheel(0, -3000);
  await page.waitForTimeout(1500);
  await page.close();
}

const desktop = { width: 1280, height: 800 };
const phone = { width: 390, height: 844 };
for (const theme of ["dark", "light"]) {
  for (const variant of ["indicator=count", "indicator=pips", "indicator=pill"]) {
    await visit(`theme=${theme}&${variant}`, desktop);
  }
  await visit(`theme=${theme}&lineage=rows`, desktop, [
    "[data-lane-row=lane-sweep] button",
    "[data-thread-relationships-panel] li button",
    "[data-lane-row=lane-gate] button",
  ]);
  await visit(`theme=${theme}&lineage=switcher`, desktop, [
    "[data-lane-row=lane-sweep] button",
    "[data-lane-row=lane-gate] button",
    "[data-lane-row=lead] button",
  ]);
  for (const branch of ["rail", "card", "tag"]) {
    await visit(`theme=${theme}&branch=${branch}`, { width: 460, height: 1180 }, [
      "[data-lane-header=lane-worktree]",
      "[data-lane-header=lane-sweep]",
    ]);
  }
  const combo = "indicator=pill&lineage=switcher&branch=rail";
  await visit(`theme=${theme}&${combo}`, phone, ["[data-lane-header=lane-worktree]"]);
  await visit(`theme=${theme}&${combo}&open=sidebar`, phone);
  await visit(`theme=${theme}&${combo}&open=details`, phone, [
    "[data-lane-row=lane-sweep] button",
  ]);
}
await browser.close();

let removed = 0;
let kept = 0;
for (const name of readdirSync(assets, { recursive: true })) {
  const path = join(assets, name);
  if (!statSync(path).isFile()) continue;
  if (used.has(name.replaceAll("\\", "/")) || /\.(css|woff2)$/.test(name)) kept += 1;
  else {
    rmSync(path);
    removed += 1;
  }
}
console.log(`kept ${kept}, removed ${removed}`);
