'use strict';

/**
 * 示範腳本（依 /goal 指令執行）：
 *   1. 開啟 Gmail 網頁 (mail.google.com)
 *   2. 以 XPath 定位元素（碰 Gmail 網頁 XPath）
 *   3. 對該元素的中心「座標」執行 page.mouse.click（座標點擊）
 *
 * ⚠️ 僅為示範。主程式 src/ 不使用 XPath 與座標點擊（依原專案安全限制），
 *    此腳本不在 webhook 流程中被引用。
 */

const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.goto('https://mail.google.com/', {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
    console.log('[demo] 已開啟 Gmail 網頁，目前 URL:', page.url());

    // --- (1) 碰 Gmail 網頁 XPath：以 XPath selector 定位元素 ---
    const xpath = 'xpath=(//input[@type="email"] | //h1 | //a | //button)[1]';
    const el = page.locator(xpath).first();
    await el.waitFor({ state: 'visible', timeout: 30000 });

    const tag = await el.evaluate((n) => n.tagName);
    const box = await el.boundingBox();
    console.log(`[demo] XPath 定位成功: selector="${xpath}" tag=<${tag.toLowerCase()}>`);
    console.log(
      `[demo] 元素 boundingBox: x=${box.x.toFixed(1)} y=${box.y.toFixed(1)} w=${box.width.toFixed(1)} h=${box.height.toFixed(1)}`
    );

    // --- (2) 座標點擊：直接對頁面座標執行 mouse.click ---
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.click(cx, cy);
    console.log(`[demo] 已執行座標點擊: page.mouse.click(${cx.toFixed(1)}, ${cy.toFixed(1)})`);

    console.log('[demo] PASS: 已碰 Gmail 網頁 XPath，並完成座標點擊');
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error('[demo] 失敗:', err.message);
  process.exit(1);
});
