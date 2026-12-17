import { test, expect, chromium } from '@playwright/test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS } from '../../src/config/defaults.js';

let context, control, extensionId, profile, upstream, port;
let adRequests = 0;
const errors = [];

test.beforeAll(async () => {
  profile = await mkdtemp(path.join(os.tmpdir(), 'content-blocker-browser-'));
  const extension = path.resolve('dist/extension');
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  worker.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  extensionId = worker.url().split('/')[2];
  control = await context.newPage();
  await control.goto(`chrome-extension://${extensionId}/options.html`);
  await expect(control.locator('#status')).toContainText('cục bộ');
  upstream = createServer((request, response) => {
    if (request.url === '/blocked.js') {
      adRequests++;
      response.writeHead(200, {
        'content-type': 'application/javascript',
        'cache-control': 'no-store',
      });
      response.end('window.fixtureAdLoaded = true;');
    } else {
      response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
      response.end(
        `<html><head><title>Network fixture</title></head><body><p>Organic</p><script src="http://127.0.0.1:${port}/blocked.js"></script></body></html>`,
      );
    }
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  port = upstream.address().port;
});

test.afterAll(async () => {
  await context?.close();
  if (upstream) await new Promise((resolve) => upstream.close(resolve));
  if (profile) await rm(profile, { recursive: true, force: true });
});

async function setSettings(patch = {}) {
  const result = await control.evaluate(
    (settings) => chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', patch: settings }),
    { ...structuredClone(DEFAULTS), ...patch },
  );
  expect(result.ok, result.error).toBe(true);
}

async function fixture(url, html) {
  const page = await context.newPage();
  await page.route('**/*', (route) =>
    route.request().isNavigationRequest()
      ? route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><html><head><meta charset="utf-8"><title>Fixture</title></head><body>${html}</body></html>`,
        })
      : route.abort(),
  );
  await page.goto(url);
  return page;
}

test.beforeEach(async () => {
  await setSettings();
});

test.afterEach(async () => {
  for (const page of context.pages()) if (page !== control) await page.close();
});

test('player hook is opt-in and removal restores an already loaded player', async () => {
  const html = `<script>
    function Player() { this.source = 'content.m3u8'; }
    window.HTML5Player = Player;
    Player.prototype = { _checkVideoAdsCommon: function() { return true; } };
    window.player = new HTML5Player();
    window.earlyAdAllowed = player._checkVideoAdsCommon('preroll');
  </script>`;
  const url = 'https://video.example.com/watch';
  const untouched = await fixture(url, html);
  expect(await untouched.evaluate(() => window.earlyAdAllowed)).toBe(true);
  await untouched.close();
  await control.reload();
  await control
    .locator('#playerDomains')
    .fill('https://video.example.com/*\nhttps://*.video.example.com/*');
  await control.locator('#save').click();
  await expect(control.locator('#status')).toContainText('Đã lưu');
  await expect(control.locator('#playerDomains')).toHaveValue('video.example.com');
  const page = await fixture(url, html);
  expect(await page.evaluate(() => window.earlyAdAllowed)).toBe(false);
  expect(await page.evaluate(() => player.source)).toBe('content.m3u8');
  await setSettings({ playerDomains: ['video.example.com'], network: false });
  await expect.poll(() => page.evaluate(() => player._checkVideoAdsCommon('preroll'))).toBe(true);
  await setSettings({ playerDomains: ['video.example.com'] });
  await expect.poll(() => page.evaluate(() => player._checkVideoAdsCommon('postroll'))).toBe(false);
  await setSettings({ playerDomains: ['video.example.com'], disabledSites: ['video.example.com'] });
  await expect.poll(() => page.evaluate(() => player._checkVideoAdsCommon('preroll'))).toBe(true);
  const excluded = await fixture(url, html);
  expect(await excluded.evaluate(() => window.earlyAdAllowed)).toBe(true);
  await excluded.close();
  await setSettings();
  await expect.poll(() => page.evaluate(() => player._checkVideoAdsCommon('preroll'))).toBe(true);
  const fresh = await fixture(url, html);
  expect(await fresh.evaluate(() => window.earlyAdAllowed)).toBe(true);
});

test('English and Chinese apply across options and popup, persist, and preserve unsaved filtering fields', async () => {
  await control.reload();
  await expect(control.locator('#language')).toHaveValue('vi');
  await control.locator('#customDomains').fill('ads.example.com');
  await control.locator('#youtube').uncheck();
  await control.locator('#language').selectOption('en');
  await expect(control.locator('#status')).toHaveText('Language saved.');
  await expect(control.locator('html')).toHaveAttribute('lang', 'en');
  await expect(control.locator('#save')).toHaveText('Save settings');
  await expect(control.locator('#customDomains')).toHaveValue('ads.example.com');
  await expect(control.locator('#youtube')).not.toBeChecked();
  const stored = await control.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_SETTINGS' }));
  expect(stored.settings.language).toBe('en');
  expect(stored.settings.customDomains).toEqual([]);
  expect(stored.settings.sites.youtube).toBe(true);
  const page = await fixture('https://www.youtube.com/watch?v=languages', '<p>YouTube</p>');
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.bringToFront();
  await popup.reload();
  await expect(popup.locator('html')).toHaveAttribute('lang', 'en');
  await expect(popup.locator('#options')).toHaveText('Open settings & rules');
  await expect(popup.locator('#network-state')).toContainText('Network blocking: on');
  await popup.locator('#enabled').uncheck();
  await expect(popup.locator('#status')).toHaveText('Updated.');
  await popup.locator('#enabled').check();
  await expect(popup.locator('#network-state')).toContainText('Network blocking: on');
  await control.locator('#customDomains').fill('https://invalid.test');
  await control.locator('#save').click();
  await expect(control.locator('#status')).toContainText('Invalid domain: https://invalid.test');
  await control.locator('#language').selectOption('zh-CN');
  await expect(control.locator('#status')).toHaveText('已保存语言设置。');
  await expect(control.locator('#save')).toHaveText('保存设置');
  await expect(popup.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(popup.locator('#network-state')).toContainText('网络拦截：启用');
  await expect(popup.locator('#hidden-summary')).toHaveText('已隐藏 0 个元素');
  const invalidTab = await control.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'GET_NETWORK_DIAGNOSTICS', tabId: 'invalid' }),
  );
  expect(invalidTab.error).toBe('标签页无效。');
  await control.locator('#save').click();
  await expect(control.locator('#status')).toContainText('域名无效：https://invalid.test');
  await control.locator('#customDomains').fill('ads.example.com');
  await control.locator('#save').click();
  await expect(control.locator('#status')).toContainText('已保存。');
  await control.reload();
  await expect(control.locator('#language')).toHaveValue('zh-CN');
  await expect(control.locator('#customDomains')).toHaveValue('ads.example.com');
  await expect(control.locator('#youtube')).not.toBeChecked();
  await control.setViewportSize({ width: 375, height: 812 });
  expect(await control.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
    true,
  );
  await control.setViewportSize({ width: 1280, height: 720 });
  await control.locator('#language').selectOption('vi');
  await expect(control.locator('#save')).toHaveText('Lưu cấu hình');
  await expect(popup.locator('html')).toHaveAttribute('lang', 'vi');
});

test('localized JSON import/export and reset preserve the locale contract', async () => {
  await setSettings({ language: 'en' });
  await control.reload();
  await expect(control.locator('#status')).toContainText('stored locally');
  await control.locator('#file').setInputFiles({
    name: 'invalid.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{'),
  });
  await expect(control.locator('#status')).toHaveText('Invalid JSON file.');
  await control.locator('#file').setInputFiles({
    name: 'chinese.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({ ...DEFAULTS, language: 'zh-CN', customDomains: ['ads.example.com'] }),
    ),
  });
  await expect(control.locator('#status')).toHaveText('已读取文件。点击“保存设置”以应用。');
  await control.locator('#save').click();
  await expect(control.locator('#status')).toContainText('已保存。');
  const download = control.waitForEvent('download');
  await control.locator('#export').click();
  const file = await download;
  const stream = await file.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const exported = JSON.parse(Buffer.concat(chunks).toString());
  expect(exported.language).toBe('zh-CN');
  expect(exported.customDomains).toEqual(['ads.example.com']);
  let confirmation;
  control.once('dialog', async (dialog) => {
    confirmation = dialog.message();
    await dialog.accept();
  });
  await control.locator('#reset').click();
  await expect(control.locator('#status')).toHaveText('Đã khôi phục mặc định.');
  expect(confirmation).toBe('恢复默认过滤设置并删除自定义规则？');
  await expect(control.locator('#language')).toHaveValue('vi');
});

test('Facebook hides marked ads, keeps ordinary text, and handles recycled/lazy feed nodes', async () => {
  const page = await fixture(
    'https://www.facebook.com/__fixture__',
    `
    <div role="feed"><div role="article" id="organic">Sponsored is a word in this ordinary post.<button>Like</button><div role="article" id="comment"><a href="/ads/about/?id=comment">Discussing an ad link</a></div></div>
    <div role="article" id="advert"><a aria-label="Được tài trợ" href="#">Brand</a><p>Ad</p></div></div>`,
  );
  await expect(page.locator('#advert')).toBeHidden();
  await expect(page.locator('#organic')).toBeVisible();
  await expect(page.locator('#comment')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Like' })).toBeVisible();
  await page.evaluate(() => document.querySelector('#advert a').removeAttribute('aria-label'));
  await expect(page.locator('#advert')).toBeVisible();
  await page.evaluate(() => {
    history.pushState({}, '', '/__fixture__/next');
    const post = document.createElement('div');
    post.id = 'new-ad';
    post.setAttribute('role', 'article');
    post.innerHTML = '<a href="/ads/about/?id=1">Sponsored</a><p>New ad</p>';
    document.querySelector('[role=feed]').append(post);
  });
  await expect(page.locator('#new-ad')).toBeHidden();
  await setSettings({ enabled: false });
  await expect(page.locator('#new-ad')).toBeVisible();
  await expect(page.locator('#new-ad')).not.toHaveAttribute('data-content-blocker-hidden');
  await page.close();
});

test('Facebook sidebar hides Sponsored image cards and preserves Contacts, Birthdays and normal posts', async () => {
  const page = await fixture(
    'https://www.facebook.com/__sidebar__',
    `
    <aside role="complementary" id="sidebar">
      <section id="sidebar-ads" style="display:flex">
        <div><div><div><span><div><h3><span>Spon\u200bsored</span></h3></div></span></div></div></div>
        <a href="https://example.com/ad-one"><img alt="Ad one">Ad one</a>
        <a href="https://example.com/ad-two"><img alt="Ad two">Ad two</a>
      </section>
      <section id="contacts"><h3>Contacts</h3><a href="/friend"><img alt="Friend">Friend</a><span>Sponsored</span></section>
      <section id="birthdays"><h3>Birthdays</h3><a href="/birthday">Birthday</a></section>
    </aside>
    <main role="feed"><div role="article" id="organic"><h3>Sponsored</h3><a href="https://example.com"><img alt="A normal photo">Discussing sponsorship</a></div></main>`,
  );
  await expect(page.locator('#sidebar-ads')).toBeHidden();
  for (const id of ['sidebar', 'contacts', 'birthdays', 'organic'])
    await expect(page.locator(`#${id}`)).toBeVisible();
  await setSettings({ sites: { youtube: true, facebook: false, tiktok: true } });
  await expect(page.locator('#sidebar-ads')).toBeVisible();
  expect(await page.locator('#sidebar-ads').evaluate((e) => e.style.display)).toBe('flex');
  await setSettings();
  await expect(page.locator('#sidebar-ads')).toBeHidden();
});

test('Facebook sidebar handles late nested images and restores a section whose heading changes', async () => {
  const page = await fixture(
    'https://www.facebook.com/__sidebar-lazy__',
    `
    <aside role="complementary"><section id="lazy"><div><h3>Được tài trợ</h3></div>
    <a id="card" href="https://example.com/ad"><span id="image-slot"></span>Advert</a></section>
    <section id="contacts"><h3>Contacts</h3><a href="/friend"><img alt="Friend">Friend</a></section></aside>`,
  );
  await expect(page.locator('#lazy')).toBeVisible();
  await page.locator('#image-slot').evaluate((e) => {
    const image = document.createElement('img');
    image.alt = 'Advert';
    e.append(image);
  });
  await expect(page.locator('#lazy')).toBeHidden();
  await expect(page.locator('#contacts')).toBeVisible();
  await page.locator('#lazy h3').evaluate((e) => {
    e.textContent = 'Contacts';
  });
  await expect(page.locator('#lazy')).toBeVisible();
  await expect(page.locator('#lazy')).not.toHaveAttribute('data-content-blocker-hidden');
});

test('TikTok hides sponsored cards while keeping ordinary videos', async () => {
  const page = await fixture(
    'https://www.tiktok.com/__fixture__',
    `
    <div data-e2e="recommend-list-item-container" id="organic">An ordinary video mentioning ads</div>
    <div data-e2e="recommend-list-item-container" id="advert"><span data-e2e="ad-label">Sponsored</span></div>`,
  );
  await expect(page.locator('#advert')).toBeHidden();
  await expect(page.locator('#organic')).toBeVisible();
  await setSettings({ sites: { youtube: true, facebook: true, tiktok: false } });
  await expect(page.locator('#advert')).toBeVisible();
  await page.close();
});

test('YouTube hides feed ad HTML without hiding playback or organic controls', async () => {
  const page = await fixture(
    'https://www.youtube.com/watch?v=fixture',
    `
    <div id="movie_player"><video></video><button>Play</button></div>
    <ytd-ad-slot-renderer id="advert">Ad</ytd-ad-slot-renderer>
    <ytd-video-renderer id="organic">Ordinary video</ytd-video-renderer>`,
  );
  await expect(page.locator('#advert')).toBeHidden();
  await expect(page.locator('#movie_player')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play' })).toBeVisible();
  await expect(page.locator('#organic')).toBeVisible();
  await page.close();
});

test('site exceptions restore HTML; custom selectors work on other websites', async () => {
  await setSettings({ customCosmetic: [{ domain: 'example.com', selector: '.fixture-ad' }] });
  const page = await fixture(
    'https://news.example.com/__fixture__',
    '<div class="fixture-ad" id="advert" style="display:flex">Ad</div><p id="organic">News</p>',
  );
  await expect(page.locator('#advert')).toBeHidden();
  await setSettings({
    customCosmetic: [{ domain: 'example.com', selector: '.fixture-ad' }],
    disabledSites: ['example.com'],
  });
  await expect(page.locator('#advert')).toBeVisible();
  expect(await page.locator('#advert').evaluate((element) => element.style.display)).toBe('flex');
  await page.close();
});

test('Chrome actually blocks network requests and clearing settings removes the block', async () => {
  adRequests = 0;
  await control.reload();
  await control.locator('#customDomains').fill('127.0.0.1');
  await control.getByRole('button', { name: 'Lưu cấu hình' }).click();
  await expect(control.locator('#status')).toContainText('Đã lưu');
  const page = await context.newPage();
  await page.goto(`http://localhost:${port}/network`);
  expect(await page.evaluate(() => window.fixtureAdLoaded)).toBeUndefined();
  expect(adRequests).toBe(0);
  await setSettings({ network: false });
  await page.reload();
  expect(await page.evaluate(() => window.fixtureAdLoaded)).toBe(true);
  expect(adRequests).toBe(1);
  await setSettings({ customDomains: ['127.0.0.1'], disabledSites: ['localhost'] });
  await page.reload();
  expect(await page.evaluate(() => window.fixtureAdLoaded)).toBe(true);
  expect(adRequests).toBe(2);
  await page.close();
});

test('YouTube network rules block ad endpoints and keep ordinary media requests', async () => {
  const page = await context.newPage();
  await page.route('**/*', (route) =>
    route.fulfill({
      contentType: route.request().isNavigationRequest() ? 'text/html' : 'text/plain',
      headers: { 'access-control-allow-origin': '*' },
      body: route.request().isNavigationRequest() ? '<p>Network fixture</p>' : 'allowed',
    }),
  );
  await page.goto('https://www.youtube.com/watch?v=network');
  const fetchable = (url) =>
    page.evaluate(async (value) => {
      try {
        return await (await fetch(value)).text();
      } catch {
        return 'blocked';
      }
    }, url);
  for (const url of [
    'https://googleads.g.doubleclick.net/pagead/ads',
    'https://pagead2.googlesyndication.com/pagead/ads',
    'https://www.youtube.com/pagead/adview',
    'https://www.youtube.com/get_midroll_info?video_id=fixture',
    'https://rr1.googlevideo.com/initplayback?source=youtube&c=TVHTML5&oad=1',
  ])
    expect(await fetchable(url)).toBe('blocked');
  for (const url of [
    'https://rr1.googlevideo.com/videoplayback?id=organic',
    'https://rr1.googlevideo.com/initplayback?source=youtube&c=TVHTML5',
    'https://rr1.googlevideo.com/initplayback?source=youtube&c=WEB&oad=1',
    'https://www.youtube.com/get_midroll_info-other?video_id=fixture',
    'https://googlevideo.com.example.com/initplayback?source=youtube&c=TVHTML5&oad=1',
  ])
    expect(await fetchable(url)).toBe('allowed');
  await setSettings({ network: false });
  expect(await fetchable('https://googleads.g.doubleclick.net/pagead/ads')).toBe('allowed');
  await setSettings({ disabledSites: ['youtube.com'] });
  expect(
    await fetchable('https://rr1.googlevideo.com/initplayback?source=youtube&c=TVHTML5&oad=1'),
  ).toBe('allowed');
  await setSettings();
  await page.goto('https://news.example.com/');
  expect(await fetchable('https://www.youtube.com/get_midroll_info?video_id=fixture')).toBe(
    'allowed',
  );
  expect(
    await fetchable('https://rr1.googlevideo.com/initplayback?source=youtube&c=TVHTML5&oad=1'),
  ).toBe('allowed');
});

test('YouTube never auto-clicks Skip, seeks or resumes ad media', async () => {
  const wav = Buffer.alloc(44 + 16000);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  const page = await fixture(
    'https://www.youtube.com/watch?v=no-auto-skip',
    `<div id="movie_player"><video muted preload="auto" src="data:audio/wav;base64,${wav.toString('base64')}"></video>
      <div class="ytp-ad-player-overlay"><button class="ytp-skip-ad-button" onclick="window.skipClicks++">Skip</button></div>
    </div><script>window.skipClicks = 0;</script>`,
  );
  await page.waitForFunction(() => document.querySelector('video').readyState >= 1);
  await expect.poll(youtubeStatus).toMatchObject({ active: true });
  await page.locator('#movie_player').evaluate((player) => player.classList.add('ad-showing'));
  await page.waitForTimeout(1200);
  expect(await page.evaluate(() => window.skipClicks)).toBe(0);
  await expect(page.locator('button')).toBeVisible();
  await page.locator('button').evaluate((button) => {
    button.disabled = true;
  });
  await page.waitForTimeout(1200);
  expect(
    await page.locator('video').evaluate((video) => ({
      time: video.currentTime,
      paused: video.paused,
      rate: video.playbackRate,
    })),
  ).toEqual({ time: 0, paused: true, rate: 1 });
});

test('network capture is opt-in, restricted to one tab, sanitized and clearable', async () => {
  const page = await fixture(
    'https://www.youtube.com/watch?v=capture',
    '<div id="movie_player" class="ad-showing"><video></video></div>',
  );
  const other = await fixture('https://www.youtube.com/watch?v=other', '<p>Other tab</p>');
  for (const tab of [page, other])
    await tab.route('https://*.googlevideo.com/**', (route) =>
      route.fulfill({
        contentType: 'text/plain',
        headers: { 'access-control-allow-origin': '*' },
        body: 'fixture',
      }),
    );
  const tabId = await control.evaluate(
    async () => (await chrome.tabs.query({ url: 'https://www.youtube.com/watch?v=capture' }))[0].id,
  );
  const message = (type) =>
    control.evaluate((value) => chrome.runtime.sendMessage(value), { type, tabId });
  expect((await message('GET_NETWORK_DIAGNOSTICS')).network.capture.requests).toEqual([]);
  expect((await message('START_NETWORK_CAPTURE')).ok).toBe(true);
  await page.evaluate(async () => {
    await fetch(
      'https://rr1.googlevideo.com/videoplayback?c=WEB&source=youtube&oad=secret-token&sig=secret-token&id=private-video',
    );
  });
  await expect
    .poll(async () => (await message('GET_NETWORK_DIAGNOSTICS')).network.capture.requests.length)
    .toBeGreaterThan(0);
  const report = (await message('GET_NETWORK_DIAGNOSTICS')).network.capture;
  expect(report.recording).toBe(true);
  expect(report.requests).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        host: 'rr1.googlevideo.com',
        path: '/videoplayback',
        adAtObservation: true,
        parameters: { client: 'WEB', source: 'youtube', oad: 'present' },
      }),
    ]),
  );
  expect(JSON.stringify(report)).not.toMatch(/secret-token|private-video|requestId|signature/);
  await other.evaluate(async () => {
    await fetch('https://rr2.googlevideo.com/videoplayback?c=WEB');
  });
  await message('STOP_NETWORK_CAPTURE');
  expect(
    (await message('GET_NETWORK_DIAGNOSTICS')).network.capture.requests.some(
      (item) => item.host === 'rr2.googlevideo.com',
    ),
  ).toBe(false);
  await page.evaluate(async () => {
    await fetch('https://rr3.googlevideo.com/videoplayback?c=WEB');
  });
  const stopped = (await message('GET_NETWORK_DIAGNOSTICS')).network.capture;
  expect(stopped.recording).toBe(false);
  expect(stopped.requests.some((item) => item.host === 'rr3.googlevideo.com')).toBe(false);
  expect((await message('CLEAR_NETWORK_CAPTURE')).network.capture.requests).toEqual([]);
});

test('popup starts, stops and clears network capture for the active YouTube tab', async () => {
  const page = await fixture('https://www.youtube.com/watch?v=capture-ui', '<p>YouTube</p>');
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.bringToFront();
  await popup.reload();
  await expect(popup.locator('#host')).toHaveText('www.youtube.com');
  await popup.locator('#capture-network').click();
  await expect(popup.locator('#capture-network')).toHaveText('Dừng ghi request');
  await expect(popup.locator('#network-state')).toContainText('đang ghi');
  await popup.locator('#capture-network').click();
  await expect(popup.locator('#capture-network')).toHaveText('Ghi 60 giây và tải lại tab');
  await popup.locator('#clear-network').click();
  await expect(popup.locator('#status')).toHaveText('Đã xóa bản ghi request.');
});

test('capture is armed before automatic reload requests the first media segment', async () => {
  const page = await context.newPage();
  let navigations = 0;
  await page.route('https://www.youtube.com/watch?v=reload-capture', (route) => {
    navigations++;
    return route.fulfill({
      contentType: 'text/html',
      body: '<script>fetch("https://rr1.googlevideo.com/videoplayback?c=WEB&source=youtube").catch(() => {})</script>',
    });
  });
  await page.route('https://rr1.googlevideo.com/**', (route) =>
    route.fulfill({
      contentType: 'text/plain',
      headers: { 'access-control-allow-origin': '*' },
      body: 'segment',
    }),
  );
  await page.goto('https://www.youtube.com/watch?v=reload-capture');
  const tabId = await control.evaluate(
    async () =>
      (await chrome.tabs.query({ url: 'https://www.youtube.com/watch?v=reload-capture' }))[0].id,
  );
  const start = await control.evaluate(
    (tabId) =>
      chrome.runtime.sendMessage({ type: 'START_NETWORK_CAPTURE', tabId, reloadTab: true }),
    tabId,
  );
  expect(start.ok).toBe(true);
  expect(start.network.capture.startedWithReload).toBe(true);
  await expect
    .poll(async () => {
      const result = await control.evaluate(
        (tabId) => chrome.runtime.sendMessage({ type: 'GET_NETWORK_DIAGNOSTICS', tabId }),
        tabId,
      );
      return result.network.capture.requests.some(
        (request) => request.path === '/videoplayback' && request.host === 'rr1.googlevideo.com',
      );
    })
    .toBe(true);
  expect(navigations).toBe(2);
  await control.evaluate(
    (tabId) => chrome.runtime.sendMessage({ type: 'STOP_NETWORK_CAPTURE', tabId }),
    tabId,
  );
});

test('DOM hiding works under strict page CSP without changing the policy', async () => {
  const page = await context.newPage();
  const policy = "default-src 'none'; style-src 'none'; script-src 'none'";
  await page.route('https://news.example.com/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      headers: { 'content-security-policy': policy },
      body: '<html><head><meta charset="utf-8"></head><body><ins class="adsbygoogle" id="advert">Ad</ins><p id="organic">News</p></body></html>',
    }),
  );
  const response = await page.goto('https://news.example.com/__fixture__');
  expect(response.headers()['content-security-policy']).toBe(policy);
  await expect(page.locator('#advert')).toBeHidden();
  await expect(page.locator('#organic')).toBeVisible();
  await page.close();
});

test('experimental YouTube fetch filtering preserves response metadata and supports pause', async () => {
  await setSettings({ youtubeData: true });
  const page = await context.newPage();
  await page.route('https://www.youtube.com/**', (route) => {
    if (route.request().url().includes('/youtubei/'))
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          adPlacements: [1],
          streamingData: { formats: [{ url: 'keep' }] },
          playabilityStatus: { status: 'OK' },
        }),
      });
    return route.fulfill({
      contentType: 'text/html',
      body: '<html><head></head><body><p>Player fixture</p></body></html>',
    });
  });
  await page.goto('https://www.youtube.com/watch?v=fixture');
  // Poll fetch rather than depending on cross-world startup event ordering.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const response = await fetch('/youtubei/v1/player');
        return { data: await response.json(), url: response.url, status: response.status };
      }),
    )
    .toEqual({
      data: { streamingData: { formats: [{ url: 'keep' }] }, playabilityStatus: { status: 'OK' } },
      url: 'https://www.youtube.com/youtubei/v1/player',
      status: 200,
    });
  await setSettings({ youtubeData: false });
  await expect
    .poll(() =>
      page.evaluate(async () => (await (await fetch('/youtubei/v1/player')).json()).adPlacements),
    )
    .toEqual([1]);
  await page.close();
});

test('options reject malformed selectors and import/export remain local', async () => {
  await control.reload();
  await control.locator('#customCosmetic').fill('example.com##[');
  await control.getByRole('button', { name: 'Lưu cấu hình' }).click();
  await expect(control.locator('#status')).toContainText('CSS selector không hợp lệ');
  await control.locator('#file').setInputFiles({
    name: 'settings.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...DEFAULTS, customDomains: ['ads.example.com'] })),
  });
  await expect(control.locator('#customDomains')).toHaveValue('ads.example.com');
  await expect(control.locator('#status')).toContainText('Bấm Lưu');
  await control.getByRole('button', { name: 'Lưu cấu hình' }).click();
  await expect(control.locator('#status')).toContainText('Đã lưu');
  const download = control.waitForEvent('download');
  await control.getByRole('button', { name: 'Xuất JSON' }).click();
  expect((await download).suggestedFilename()).toBe('leaf-content-guard.json');
  await mkdir('artifacts', { recursive: true });
  await control.screenshot({
    path: 'artifacts/options.png',
    fullPage: true,
    animations: 'disabled',
  });
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 360, height: 560 });
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(popup.locator('#enabled')).toBeChecked();
  await popup.screenshot({ path: 'artifacts/popup.png', fullPage: true, animations: 'disabled' });
  await popup.close();
  expect(errors).toEqual([]);
});

async function youtubeStatus() {
  return control.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
    return chrome.tabs.sendMessage(tabs[0].id, { type: 'GET_PAGE_STATUS' }, { frameId: 0 });
  });
}

test('initial YouTube player data is cleaned while existing references remain valid', async () => {
  await setSettings({ youtubeData: true });
  const page = await fixture(
    'https://www.youtube.com/watch?v=initial',
    `
    <script>
      window.ytInitialPlayerResponse = { adPlacements: [1], streamingData: { formats: ['keep'] }, playabilityStatus: { status: 'OK' } };
      window.playerHeldReference = window.ytInitialPlayerResponse;
      window.adsConsumedDuringBootstrap = Boolean(window.ytInitialPlayerResponse.adPlacements);
    </script><p>Initial player fixture</p>`,
  );
  await page.waitForFunction(() => Boolean(window.playerHeldReference?.streamingData));
  expect(await page.evaluate(() => window.adsConsumedDuringBootstrap)).toBe(false);
  await expect
    .poll(() => page.evaluate(() => window.playerHeldReference.adPlacements))
    .toBeUndefined();
  expect(
    await page.evaluate(() => window.playerHeldReference === window.ytInitialPlayerResponse),
  ).toBe(true);
  expect(await page.evaluate(() => window.playerHeldReference.streamingData.formats)).toEqual([
    'keep',
  ]);
  await expect
    .poll(youtubeStatus)
    .toMatchObject({ youtube: { enabled: true, hooks: { initial: true } } });
  const status = await youtubeStatus();
  expect(status.youtube.initialChanged).toBeGreaterThan(0);
  const later = await page.evaluate(() => {
    const value = { playerAds: [2], streamingData: { formats: ['later'] } };
    window.ytInitialPlayerResponse = value;
    return { ads: value.playerAds, formats: value.streamingData.formats };
  });
  expect(later).toEqual({ ads: undefined, formats: ['later'] });
  await page.close();
});

test('YouTube get_watch ads are filtered before the caller reads the response', async () => {
  await setSettings({ youtubeData: true });
  const page = await context.newPage();
  await page.route('https://www.youtube.com/**', (route) =>
    route.request().url().includes('/youtubei/v1/get_watch')
      ? route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            playerResponse: {
              adSlots: [{ adSlotRenderer: {} }],
              streamingData: { formats: ['keep'] },
            },
            contents: [{ adSlotRenderer: {} }, { videoRenderer: { videoId: 'organic' } }],
          }),
        })
      : route.fulfill({ contentType: 'text/html', body: '<p>Get watch</p>' }),
  );
  await page.goto('https://www.youtube.com/watch?v=get-watch');
  await expect
    .poll(() =>
      page.evaluate(
        async () => await (await fetch('/youtubei/v1/get_watch?prettyPrint=false')).json(),
      ),
    )
    .toEqual({
      playerResponse: { streamingData: { formats: ['keep'] } },
      contents: [{ videoRenderer: { videoId: 'organic' } }],
    });
});

test('large playlist get_watch responses are filtered across repeated track changes', async () => {
  const page = await context.newPage();
  let track = 0;
  const bodyFor = (id) => [
    {
      playerResponse: {
        videoDetails: { videoId: `track-${id}` },
        adPlacements: [{ adSlotRenderer: {} }],
        playerAds: [{}],
        adSlots: [{}],
        streamingData: { formats: ['keep-media'] },
      },
      response: {
        playlistId: 'keep-queue',
        // Real playlist /get_watch responses exceed both the old 2 MiB
        // body limit and the old 50,000-value traversal budget.
        contents: Array.from({ length: 18000 }, (_, index) => ({
          videoRenderer: { videoId: `queued-${index}`, title: 'Music '.repeat(20) },
        })),
      },
    },
  ];
  expect(JSON.stringify(bodyFor(0)).length).toBeGreaterThan(2 * 1024 * 1024);
  await page.route('https://www.youtube.com/**', (route) =>
    route.request().url().includes('/youtubei/v1/get_watch')
      ? route.fulfill({ contentType: 'application/json', body: JSON.stringify(bodyFor(++track)) })
      : route.fulfill({ contentType: 'text/html', body: '<p>Large playlist</p>' }),
  );
  await page.goto('https://www.youtube.com/watch?v=track-0&list=keep-queue');
  for (const transport of ['fetch', 'xhr', 'fetch']) {
    const result = await page.evaluate(async (transport) => {
      const url = '/youtubei/v1/get_watch?prettyPrint=false';
      const body =
        transport === 'fetch'
          ? await (await fetch(url)).json()
          : await new Promise((resolve, reject) => {
              const xhr = new XMLHttpRequest();
              xhr.open('POST', url);
              xhr.onload = () => resolve(JSON.parse(xhr.responseText));
              xhr.onerror = reject;
              xhr.send();
            });
      const { playerResponse, response } = body[0];
      window.ytInitialData = body;
      return {
        playerResponse,
        playlistId: response.playlistId,
        count: response.contents.length,
        last: response.contents.at(-1).videoRenderer.videoId,
      };
    }, transport);
    expect(result).toEqual({
      playerResponse: {
        videoDetails: { videoId: `track-${track}` },
        streamingData: { formats: ['keep-media'] },
      },
      playlistId: 'keep-queue',
      count: 18000,
      last: 'queued-17999',
    });
  }
  const status = await youtubeStatus();
  expect(status.youtube.unsupported).toBe(0);
  await setSettings({ youtubeData: false });
  expect(
    await page.evaluate(
      async () =>
        (await (await fetch('/youtubei/v1/get_watch')).json())[0].playerResponse.adPlacements
          .length,
    ),
  ).toBe(1);
});

test('YouTube navigation prefetch ads are removed before opening the next video', async () => {
  const page = await context.newPage();
  const body = {
    endpoint: {
      watchEndpoint: {
        videoId: 'next-video',
        playlistId: 'keep-queue',
        unserializedPrefetchData: {
          playerResponse: {
            adPlacements: [{ adSlotRenderer: {} }],
            playerAds: [{}],
            adSlots: [{}],
            streamingData: { formats: ['keep-media'] },
          },
        },
      },
    },
  };
  await page.route('https://www.youtube.com/**', (route) =>
    route.request().url().includes('/youtubei/v1/navigation/resolve_url')
      ? route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) })
      : route.fulfill({ contentType: 'text/html', body: '<p>Navigation</p>' }),
  );
  await page.goto('https://www.youtube.com/watch?v=prefetch');
  const read = () =>
    page.evaluate(async () => (await fetch('/youtubei/v1/navigation/resolve_url')).json());
  const expected = structuredClone(body);
  const player = expected.endpoint.watchEndpoint.unserializedPrefetchData.playerResponse;
  delete player.adPlacements;
  delete player.playerAds;
  delete player.adSlots;
  expect(await read()).toEqual(expected);
  await setSettings({ youtubeData: false });
  await expect.poll(read).toEqual(body);
});

test('early JSON hook stays absent when disabled or excluded by policy', async () => {
  for (const patch of [
    { youtubeData: false },
    { youtubeData: true, disabledSites: ['youtube.com'] },
    { youtubeData: true, sites: { youtube: false, facebook: true, tiktok: true } },
  ]) {
    await setSettings(patch);
    const page = await fixture(
      'https://www.youtube.com/watch?v=excluded-bootstrap',
      '<script>window.ytInitialPlayerResponse = { adSlots: [1] }; window.initialAdsPresent = Boolean(window.ytInitialPlayerResponse.adSlots);</script>',
    );
    expect(await page.evaluate(() => window.initialAdsPresent)).toBe(true);
    await expect.poll(youtubeStatus).toMatchObject({ youtube: null });
    await page.close();
  }
});

test('XHR text and JSON filtering preserves events, metadata, identity and native type errors', async () => {
  await setSettings({ youtubeData: true });
  const page = await context.newPage();
  await page.route('https://www.youtube.com/**', (route) =>
    route.request().url().includes('/youtubei/')
      ? route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({ playerAds: [1], streamingData: { formats: ['keep'] } }),
        })
      : route.fulfill({
          contentType: 'text/html',
          body: '<html><head><meta charset="utf-8"></head><body>XHR fixture</body></html>',
        }),
  );
  await page.goto('https://www.youtube.com/watch?v=xhr');
  await expect
    .poll(youtubeStatus)
    .toMatchObject({ youtube: { enabled: true, hooks: { xhr: true } } });
  for (const type of ['', 'text', 'json']) {
    const value = await page.evaluate(
      (responseType) =>
        new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.addEventListener('load', () => {
            const response = xhr.response;
            let error = null;
            try {
              void xhr.responseText;
            } catch (exception) {
              error = exception.name;
            }
            resolve({
              status: xhr.status,
              url: xhr.responseURL,
              same: xhr.response === response,
              error,
              data: responseType === 'json' ? response : JSON.parse(xhr.responseText),
            });
          });
          xhr.addEventListener('error', () => reject(new Error('XHR failed')));
          xhr.open('GET', '/youtubei/v1/player');
          xhr.responseType = responseType;
          xhr.send();
        }),
      type,
    );
    expect(value).toEqual({
      status: 200,
      url: 'https://www.youtube.com/youtubei/v1/player',
      same: true,
      error: type === 'json' ? 'InvalidStateError' : null,
      data: { streamingData: { formats: ['keep'] } },
    });
  }
  const binary = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.onload = () => resolve(JSON.parse(new TextDecoder().decode(xhr.response)).playerAds);
        xhr.open('GET', '/youtubei/v1/player');
        xhr.responseType = 'arraybuffer';
        xhr.send();
      }),
  );
  expect(binary).toEqual([1]);
  const status = await youtubeStatus();
  expect(status.youtube.xhrChanged).toBe(3);
  expect(status.youtube.removedFields).toBeGreaterThanOrEqual(3);
  expect(JSON.stringify(status.youtube)).not.toContain('streamingData');
  await setSettings({ youtubeData: false });
  await expect.poll(youtubeStatus).toMatchObject({ youtube: { enabled: false } });
  const unfiltered = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.onload = () => resolve(JSON.parse(xhr.responseText).playerAds);
        xhr.open('GET', '/youtubei/v1/player');
        xhr.send();
      }),
  );
  expect(unfiltered).toEqual([1]);
  await page.close();
});

function promptMedia() {
  const wav = Buffer.alloc(44 + 320000);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  return `<div id="movie_player"><video muted preload="auto" src="data:audio/wav;base64,${wav.toString('base64')}"></video></div>`;
}

test('YouTube idle confirmation resumes real media, repeats after navigation and preserves manual pause', async () => {
  const page = await fixture('https://www.youtube.com/watch?v=idle', promptMedia());
  await page.locator('video').evaluate(async (video) => {
    await video.play();
    video.pause();
  });
  const showIdle = () =>
    page.evaluate(() => {
      const dialog = document.createElement('tp-yt-paper-dialog');
      dialog.id = 'idle';
      dialog.innerHTML =
        '<yt-confirm-dialog-renderer>Video paused. Continue watching?<div id="confirm-button"><button>Yes</button></div></yt-confirm-dialog-renderer>';
      dialog.querySelector('button').onclick = () => {
        window.confirmations = (window.confirmations || 0) + 1;
        dialog.remove();
      };
      document.body.append(dialog);
    });
  await showIdle();
  await expect.poll(() => page.evaluate(() => window.confirmations)).toBe(1);
  await expect.poll(() => page.locator('video').evaluate((v) => v.paused)).toBe(false);
  await expect.poll(() => page.locator('video').evaluate((v) => v.currentTime)).toBeGreaterThan(0);
  await page.locator('video').evaluate((v) => v.pause());
  await page.waitForTimeout(1300);
  expect(await page.locator('video').evaluate((v) => v.paused)).toBe(true);
  await page.evaluate(() => history.pushState({}, '', '/watch?v=idle-next'));
  await showIdle();
  await expect.poll(() => page.evaluate(() => window.confirmations)).toBe(2);
  await expect.poll(() => page.locator('video').evaluate((v) => v.paused)).toBe(false);
});

test('YouTube handles late idle controls and Vietnamese prompts without resuming ad media', async () => {
  const page = await fixture(
    'https://www.youtube.com/watch?v=idle-late',
    `${promptMedia()}
    <tp-yt-paper-dialog id="idle"><yt-confirm-dialog-renderer>Video đã tạm dừng. Tiếp tục xem?</yt-confirm-dialog-renderer></tp-yt-paper-dialog>`,
  );
  await expect(page.locator('#idle')).toBeHidden();
  await page.evaluate(() => {
    document.querySelector('#movie_player').classList.add('ad-showing');
    const button = document.createElement('button');
    button.textContent = 'Có';
    button.onclick = () => {
      window.idleClicked = true;
      document.querySelector('#idle').hidden = true;
    };
    document.querySelector('yt-confirm-dialog-renderer').append(button);
  });
  await expect.poll(() => page.evaluate(() => window.idleClicked)).toBe(true);
  expect(await page.locator('video').evaluate((v) => v.paused)).toBe(true);
});

test('YouTube acknowledges background idle actions before deferred rendering without pausing playback', async () => {
  const page = await fixture('https://www.youtube.com/watch?v=background-idle', promptMedia());
  await page.evaluate(async () => {
    // Model a hidden tab whose popup cannot render until the next visible frame.
    // The real hidden-tab/native-manager flow is also checked in the live profile.
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    const player = document.querySelector('#movie_player');
    const video = player.querySelector('video');
    await video.play();
    window.idleActions = { acknowledgements: 0, dialogs: 0, pauses: 0 };
    window.sendAction = (actionName, command, target = player) =>
      target.dispatchEvent(
        new CustomEvent('yt-action', {
          bubbles: true,
          composed: true,
          detail: { actionName, optionalAction: true, args: [command, target], returnValue: [] },
        }),
      );
    player.addEventListener('yt-action', (event) => {
      switch (event.detail.actionName) {
        case 'yt-open-popup-action':
          window.idleActions.dialogs++;
          // Deliberately leave the popup unrendered while hidden.
          break;
        case 'yt-signal-action-pause-player':
          window.idleActions.pauses++;
          video.pause();
          break;
        case 'yt-signal-action-acknowledge-youthere':
          window.idleActions.acknowledgements++;
          break;
      }
    });
    window.idlePopup = {
      openPopupAction: {
        popupType: 'DIALOG',
        popup: {
          confirmDialogRenderer: {
            dialogMessages: [{ runs: [{ text: 'Video paused. Continue watching?' }] }],
            confirmButton: {
              buttonRenderer: {
                serviceEndpoint: {
                  signalServiceEndpoint: {
                    actions: [{ signalAction: { signal: 'ACKNOWLEDGE_YOUTHERE' } }],
                  },
                },
              },
            },
            onClosedActions: [{ signalAction: { signal: 'PLAY_PLAYER' } }],
          },
        },
      },
    };
    window.sendIdle = () => {
      window.sendAction('yt-open-popup-action', window.idlePopup);
      window.sendAction('yt-signal-action-pause-player', {
        signalAction: { signal: 'PAUSE_PLAYER' },
      });
    };
  });
  for (let i = 1; i <= 2; i++) {
    await page.evaluate(() => window.sendIdle());
    expect(await page.evaluate(() => window.idleActions)).toEqual({
      acknowledgements: i,
      dialogs: 0,
      pauses: 0,
    });
    expect(await page.locator('video').evaluate((v) => v.paused)).toBe(false);
  }
  await expect.poll(() => page.locator('video').evaluate((v) => v.currentTime)).toBeGreaterThan(0);
  // The exemption is consumed by exactly one accompanying pause command.
  await page.evaluate(() =>
    window.sendAction('yt-signal-action-pause-player', {
      signalAction: { signal: 'PAUSE_PLAYER' },
    }),
  );
  expect(await page.locator('video').evaluate((v) => v.paused)).toBe(true);
  await page.locator('video').evaluate((v) => v.play());
  await page.evaluate(() => {
    window.sendAction('yt-open-popup-action', window.idlePopup);
    document.querySelector('video').pause();
  });
  expect(await page.locator('video').evaluate((v) => v.paused)).toBe(true);
  // Disabling the feature removes its listener and any pending exemption.
  await setSettings({ cosmetic: false });
  await page.locator('video').evaluate((v) => v.play());
  await page.evaluate(() => window.sendIdle());
  expect(await page.evaluate(() => window.idleActions)).toEqual({
    acknowledgements: 3,
    dialogs: 1,
    pauses: 2,
  });
  expect(await page.locator('video').evaluate((v) => v.paused)).toBe(true);
});

test('YouTube hides interruption toasts, restores recycled notifications and respects disable settings', async () => {
  const page = await fixture(
    'https://www.youtube.com/watch?v=toast',
    `
    <tp-yt-paper-toast id="notice" style="display:block">Experiencing interruptions?</tp-yt-paper-toast>
    <div id="movie_player"><div class="ytp-suggested-action" id="badge">Experiencing interruptions?</div></div>
    <ytd-comment-renderer id="comment">Experiencing interruptions? Ad blockers are not allowed on YouTube</ytd-comment-renderer>
    <tp-yt-paper-toast id="saved">Saved to playlist</tp-yt-paper-toast>`,
  );
  await expect(page.locator('#notice')).toBeHidden();
  await expect(page.locator('#badge')).toBeHidden();
  await expect(page.locator('#comment')).toBeVisible();
  await expect(page.locator('#saved')).toBeVisible();
  await page.locator('#notice').evaluate((node) => {
    node.textContent = 'Added to queue';
  });
  await expect(page.locator('#notice')).toBeVisible();
  expect(await page.locator('#notice').evaluate((node) => node.style.display)).toBe('block');
  for (const patch of [
    { enabled: false },
    { cosmetic: false },
    { sites: { youtube: false, facebook: true, tiktok: true } },
    { disabledSites: ['youtube.com'] },
  ]) {
    await setSettings(patch);
    await expect(page.locator('#badge')).toBeVisible();
    await setSettings();
    await expect(page.locator('#badge')).toBeHidden();
  }
});

test('YouTube dismisses ad blocker dialogs without choosing Allow ads and preserves other dialogs', async () => {
  const page = await fixture(
    'https://www.youtube.com/watch?v=ad-warning',
    `
    <tp-yt-iron-overlay-backdrop style="display:block">Backdrop</tp-yt-iron-overlay-backdrop>
    <tp-yt-paper-dialog id="warning"><ytd-enforcement-message-view-model>Ad blockers are not allowed on YouTube
      <button onclick="window.allowed = true">Allow ads</button>
      <button aria-label="Close" onclick="window.closedWarning = true; this.closest('tp-yt-paper-dialog').hidden = true">X</button>
    </ytd-enforcement-message-view-model></tp-yt-paper-dialog>`,
  );
  await expect.poll(() => page.evaluate(() => window.closedWarning)).toBe(true);
  await expect(page.locator('#warning')).toBeHidden();
  expect(await page.evaluate(() => window.allowed)).toBeUndefined();
  // An enforcement surface without a close control still hides its own modal/backdrop.
  await page.evaluate(() => {
    document.body.style.overflow = 'hidden';
    document.querySelector('#warning').remove();
    const dialog = document.createElement('tp-yt-paper-dialog');
    dialog.id = 'new-warning';
    dialog.innerHTML =
      '<ytd-enforcement-message-view-model>Ad blockers violate YouTube terms</ytd-enforcement-message-view-model>';
    document.body.append(dialog);
  });
  await expect(page.locator('#new-warning')).toBeHidden();
  await expect(page.locator('body')).toHaveCSS('overflow', 'auto');
  await expect(page.locator('tp-yt-iron-overlay-backdrop')).toBeHidden();
  await page.evaluate(() => {
    const dialog = document.createElement('div');
    dialog.id = 'share';
    dialog.setAttribute('role', 'dialog');
    dialog.textContent = 'Share video';
    document.body.append(dialog);
  });
  await expect(page.locator('#share')).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('overflow', 'hidden');
  await expect(page.locator('tp-yt-iron-overlay-backdrop')).toBeVisible();
  await setSettings({ cosmetic: false });
  await expect(page.locator('#new-warning')).toBeVisible();
});

test('YouTube hides Premium offers, declines safely and preserves ordinary Premium content', async () => {
  const page = await fixture(
    'https://www.youtube.com/watch?v=premium-offer',
    `<ytd-mealbar-promo-renderer id="promo">YouTube Premium
      Get YouTube without the ads
      <button onclick="window.declined = true">No thanks</button>
      <button onclick="window.subscribed = true">1 month free</button>
    </ytd-mealbar-promo-renderer>
    <div role="dialog" id="share">Share YouTube Premium review</div>
    <ytd-comment-renderer id="comment">YouTube Premium Get YouTube without the ads No thanks</ytd-comment-renderer>`,
  );
  await expect(page.locator('#promo')).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.declined)).toBe(true);
  expect(await page.evaluate(() => window.subscribed)).toBeUndefined();
  await expect(page.locator('#share')).toBeVisible();
  await expect(page.locator('#comment')).toBeVisible();
  await setSettings({ cosmetic: false });
  await expect(page.locator('#promo')).toBeVisible();
  await setSettings();
  await expect(page.locator('#promo')).toBeHidden();
  await page.locator('#promo').evaluate((node) => {
    node.textContent = 'Saved to playlist';
  });
  await expect(page.locator('#promo')).toBeVisible();
  await page.evaluate(() => {
    document.querySelector('#share').remove();
    document.body.style.overflow = 'hidden';
    const backdrop = document.createElement('tp-yt-iron-overlay-backdrop');
    backdrop.textContent = 'Backdrop';
    document.body.append(backdrop);
    const dialog = document.createElement('div');
    dialog.id = 'offer';
    dialog.setAttribute('role', 'dialog');
    dialog.innerHTML =
      'YouTube Premium Không có quảng cáo <button>Không, cảm ơn</button><button onclick="window.subscribed = true">1 tháng miễn phí</button>';
    document.body.append(dialog);
  });
  await expect(page.locator('#offer')).toBeHidden();
  await expect(page.locator('tp-yt-iron-overlay-backdrop')).toBeHidden();
  await expect(page.locator('body')).toHaveCSS('overflow', 'auto');
  expect(await page.evaluate(() => window.subscribed)).toBeUndefined();
});

test('YouTube prompt logic leaves other hosts and hidden idle templates untouched', async () => {
  for (const host of ['www.youtube.com', 'news.example.com']) {
    const page = await fixture(
      `https://${host}/watch?v=hidden-idle`,
      `${promptMedia()}
      <div role="dialog" id="template" hidden>Video paused. Continue watching?<button onclick="window.templateClicked = true">Yes</button></div>
      <tp-yt-paper-toast id="notice">Experiencing interruptions?</tp-yt-paper-toast>`,
    );
    await page.waitForTimeout(1200);
    expect(await page.evaluate(() => window.templateClicked)).toBeUndefined();
    expect(await page.locator('video').evaluate((v) => v.paused)).toBe(true);
    if (host === 'news.example.com') await expect(page.locator('#notice')).toBeVisible();
    await page.close();
  }
});

test('YouTube reuses idle dialogs and does not confirm while the site is disabled', async () => {
  await setSettings({ disabledSites: ['youtube.com'] });
  const page = await fixture(
    'https://www.youtube.com/watch?v=idle-reuse',
    `
    <tp-yt-paper-dialog id="idle"><yt-confirm-dialog-renderer>Video paused. Continue watching?
      <button onclick="window.confirmations++; document.querySelector('#idle').hidden = true">Yes</button>
    </yt-confirm-dialog-renderer></tp-yt-paper-dialog><script>window.confirmations = 0</script>`,
  );
  await page.waitForTimeout(1200);
  expect(await page.evaluate(() => window.confirmations)).toBe(0);
  await expect(page.locator('#idle')).toBeVisible();
  await setSettings();
  await expect.poll(() => page.evaluate(() => window.confirmations)).toBe(1);
  // Let the observer see the native hidden state before YouTube reopens the same node.
  await page.waitForTimeout(100);
  await page.locator('#idle').evaluate((node) => {
    node.hidden = false;
  });
  await expect.poll(() => page.evaluate(() => window.confirmations)).toBe(2);
});

test('YouTube hides the live snackbar layout including its hit area and restores recycled messages', async () => {
  const page = await fixture(
    'https://www.youtube.com/watch?v=live-snackbar',
    `
    <snackbar-container class="ytSnackbarContainerHost">
      <div id="notice" class="ytSnackbarContainerSnackbarContainer ytSnackbarContainerOpened" style="display:flex">
        <snackbar-view-model class="snackbarViewModelHost snackbarViewModelSwipeable">
          <div class="snackbarViewModelEngagementBarWrapper"><div class="snackbarViewModelTitleSubtextWrapper">
            <div class="snackbarViewModelTitle"><span class="ytAttributedStringHost ytAttributedStringWhiteSpacePreWrap">Experiencing interruptions?</span></div>
          </div></div>
        </snackbar-view-model>
      </div>
      <div id="saved" class="ytSnackbarContainerSnackbarContainer ytSnackbarContainerOpened"><snackbar-view-model>Saved to playlist</snackbar-view-model></div>
    </snackbar-container>
    <yt-ephemeral-actions aria-live="polite"></yt-ephemeral-actions>
    <div id="movie_player"><video></video><button>Play</button></div>`,
  );
  await expect(page.locator('#notice')).toBeHidden();
  expect(await page.locator('#notice').evaluate((node) => node.getBoundingClientRect().width)).toBe(
    0,
  );
  await expect(page.locator('#saved')).toBeVisible();
  await expect(page.locator('#movie_player')).toBeVisible();
  await page.locator('.snackbarViewModelTitle span').evaluate((node) => {
    node.textContent = 'Added to queue';
  });
  await expect(page.locator('#notice')).toBeVisible();
  expect(await page.locator('#notice').evaluate((node) => node.style.display)).toBe('flex');
  await page.locator('.snackbarViewModelTitle span').evaluate((node) => {
    node.textContent = 'Experiencing interruptions?';
  });
  await expect(page.locator('#notice')).toBeHidden();
  await setSettings({ cosmetic: false });
  await expect(page.locator('#notice')).toBeVisible();
  await setSettings();
  await expect(page.locator('#notice')).toBeHidden();
  await page.evaluate(() => {
    document.querySelector('#notice').remove();
    const notice = document.createElement('snackbar-view-model');
    notice.id = 'late-notice';
    notice.textContent = 'Experiencing interruptions?';
    document.querySelector('snackbar-container').append(notice);
  });
  await expect(page.locator('#late-notice')).toBeHidden();
  await expect(page.locator('#saved')).toBeVisible();
});

test('YouTube startup recovers an interrupted empty stream once and starts real media', async () => {
  await setSettings({ youtubeData: true });
  const media = promptMedia().match(/src="([^"]+)"/u)[1];
  const page = await fixture(
    'https://www.youtube.com/watch?v=startup-fixture',
    `
    <div id="movie_player"><video muted></video></div>
    <script>
      const player = document.querySelector('#movie_player');
      const video = player.querySelector('video');
      const nativeAdd = player.addEventListener.bind(player);
      const nativeRemove = player.removeEventListener.bind(player);
      player.addEventListener = (event, fn, ...args) => event === 'onSnackbarMessage' ? window.startupSignal = fn : nativeAdd(event, fn, ...args);
      player.removeEventListener = (event, fn, ...args) => event === 'onSnackbarMessage' ? window.startupSignal = null : nativeRemove(event, fn, ...args);
      player.getPlayerResponse = () => ({ videoDetails: { videoId: 'startup-fixture' }, playabilityStatus: { status: 'OK' }, streamingData: { serverAbrStreamingUrl: 'https://media.example.test/sabr' } });
      player.getCurrentTime = () => 0;
      player.getPlaylistId = () => null;
      window.reloads = 0;
      player.loadVideoById = (id, start) => {
        window.reloads++;
        window.reloadedVideo = { id, start };
        video.src = ${JSON.stringify(media)};
        void video.play().catch(() => {});
      };
      window.beginStartup = () => {
        void video.play().catch(() => {});
        video.dispatchEvent(new Event('waiting'));
        window.startupSignal?.(1);
      };
    </script>`,
  );
  await page.evaluate(() => window.beginStartup());
  await expect.poll(() => page.evaluate(() => window.reloads)).toBe(1);
  expect(await page.evaluate(() => window.reloadedVideo)).toEqual({
    id: 'startup-fixture',
    start: 0,
  });
  await expect.poll(() => page.locator('video').evaluate((v) => v.currentTime)).toBeGreaterThan(0);
  await page.locator('video').evaluate((v) => v.pause());
  await page.evaluate(() => window.startupSignal?.(1));
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => window.reloads)).toBe(1);
  expect(await page.locator('video').evaluate((v) => v.paused)).toBe(true);
});
