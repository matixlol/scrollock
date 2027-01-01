import { chromium } from "playwright";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "../server/server.mjs";

// The browser loads the REAL unpacked extension. Only Telegram and social-site
// HTML are fixtures; storage, messaging, service worker, fetch and timers are real.
const temp = await mkdtemp(join(tmpdir(), "scrollock-e2e-"));
const artifacts = resolve(".amp/in/artifacts");
await mkdir(artifacts, { recursive: true });
let reportingFails = false;
const cfg = {
  mock: true,
  origins: [],
  origin: "http://localhost",
  storePath: join(temp, "store.json"),
};
const server = await createServer({
  config: cfg,
  leaseDuration: 15000,
  mockFailure: () => reportingFails,
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
cfg.origin = `http://127.0.0.1:${server.address().port}`;
execFileSync(process.execPath, ["scripts/build.mjs"], {
  env: { ...process.env, API_ORIGIN: cfg.origin, EXTENSION_BUILD_NUMBER: "41" },
  stdio: "inherit",
});
let context;
const apiRequests = [];
async function eventually(check, label, timeout = 20000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((ok) => setTimeout(ok, 150));
  }
  throw new Error("Timed out: " + label);
}
async function checkTouchLayout(popup, state) {
  for (const width of [320, 390, 430]) {
    await popup.setViewportSize({ width, height: 430 });
    assert.equal(
      await popup.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
      `${state}: no horizontal overflow at ${width}px`,
    );
    for (const button of await popup.locator("button:visible").all()) {
      const box = await button.boundingBox();
      assert.ok(box.height >= 44, "touch target at least 44px high");
      assert.ok(box.x >= 0 && box.x + box.width <= width, "button fits sheet");
    }
    await popup.screenshot({
      path: join(artifacts, `scrollock-${state}-${width}.png`),
      fullPage: true,
    });
  }
  await popup.setViewportSize({ width: 390, height: 740 });
}
async function checkAppearance(page, selector, name) {
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    const background = await page
      .locator(selector)
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    const red = Number(background.match(/\d+/)[0]);
    assert.ok(
      colorScheme === "light" ? red > 200 : red < 60,
      `${name}: ${colorScheme} background`,
    );
    await page.screenshot({
      path: join(artifacts, `${name}-${colorScheme}.png`),
      fullPage: true,
    });
  }
  await page.emulateMedia({ colorScheme: "light" });
}
async function clickInlineUnblock(page) {
  // The content script deliberately uses a closed shadow root. Click the visible
  // right-aligned button with a real pointer event, not a synthetic DOM click.
  const box = await page.locator("#scrollock-gate").boundingBox();
  await page.mouse.click(box.x + box.width - 50, box.y + 38);
}
async function inlineControl(page, matcher) {
  const cdp = await page.context().newCDPSession(page);
  const { root } = await cdp.send("DOM.getDocument", {
    depth: -1,
    pierce: true,
  });
  function find(node) {
    if (matcher(node)) return node;
    for (const child of [
      ...(node.children || []),
      ...(node.shadowRoots || []),
    ]) {
      const match = find(child);
      if (match) return match;
    }
  }
  function findGate(node) {
    if (node.attributes?.includes("scrollock-gate")) return node;
    for (const child of node.children || []) {
      const match = findGate(child);
      if (match) return match;
    }
  }
  const gateNode = findGate(root);
  assert.ok(gateNode, "inline gate found through CDP inspection");
  const node = (gateNode.shadowRoots || []).map(find).find(Boolean);
  assert.ok(node, "closed-shadow control found through CDP inspection");
  const { model } = await cdp.send("DOM.getBoxModel", { nodeId: node.nodeId });
  const x =
    (model.border[0] + model.border[2] + model.border[4] + model.border[6]) / 4;
  const y =
    (model.border[1] + model.border[3] + model.border[5] + model.border[7]) / 4;
  const { object } = await cdp.send("DOM.resolveNode", { nodeId: node.nodeId });
  const { result } = await cdp.send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    functionDeclaration: `function() { return {value:this.value, unblocks:[...this.getRootNode().querySelectorAll('button')].filter(b=>b.textContent==='Unblock' && b.getClientRects().length).length}; }`,
    returnByValue: true,
  });
  await cdp.detach();
  return { x, y, ...result.value };
}
async function setMinutes(page, input, minutes) {
  await input.focus();
  await page.keyboard.press("Home");
  for (let value = 5; value < minutes; value += 5)
    await page.keyboard.press("ArrowRight");
  assert.equal(await input.inputValue(), String(minutes));
}
function isReasonInput(node) {
  return (
    node.nodeName === "INPUT" &&
    (node.attributes || []).some(
      (value, index, attributes) =>
        value === "id" && attributes[index + 1] === "reason",
    )
  );
}
async function fillInline(page, minutes, reason) {
  const input = await inlineControl(page, (node) => node.nodeName === "INPUT");
  assert.equal(input.unblocks, 1, "only one visible inline Unblock action");
  await page.mouse.click(input.x, input.y);
  await page.keyboard.press("Home");
  for (let value = 5; value < minutes; value += 5)
    await page.keyboard.press("ArrowRight");
  assert.equal(
    (await inlineControl(page, (node) => node.nodeName === "INPUT")).value,
    String(minutes),
  );
  const reasonInput = await inlineControl(page, isReasonInput);
  await page.mouse.click(reasonInput.x, reasonInput.y);
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(reason);
  assert.equal((await inlineControl(page, isReasonInput)).value, reason);
}
async function submitInline(page) {
  const submit = await inlineControl(
    page,
    (node) =>
      node.nodeName === "BUTTON" &&
      (node.attributes || []).some(
        (value, index, attributes) =>
          value === "type" && attributes[index + 1] === "submit",
      ),
  );
  await page.mouse.click(submit.x, submit.y);
}
async function openPopupForm(popup, site) {
  await popup.locator(`#${site} button`).click();
  await popup.locator("#unlock-form").waitFor({ state: "visible" });
}
async function submitPopupForm(popup, site, minutes, reason) {
  await openPopupForm(popup, site);
  await setMinutes(popup, popup.locator("#minutes"), minutes);
  await popup.locator("#reason").fill(reason);
  await popup.locator("#reason").press("Enter");
}
// Alice's post 20 answers Carol's post 10. Below it are her thread, a comment,
// a comment she answered, and recommended posts. X serves two web apps: the
// older one has data-testid attributes, the 2026 one lists of data-href posts.
function xPostPage(app) {
  const style = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>X post fixture</title><style>body{margin:0;font:16px system-ui}#app{display:flex}main{flex:1}ul{margin:0;padding:0;list-style:none}article{padding:16px;border-bottom:1px solid #ddd}aside,[data-testid=sidebarColumn]{width:120px}</style>`;
  const old = (id, handle, text, attributes = 'tabindex="0"') =>
    `<div data-testid="cellInnerDiv"><div><article data-testid="tweet" ${attributes} id="post-${id}"><div data-testid="User-Name">@${handle}</div><div>${text}</div><a href="/${handle}/status/${id}"><time>Now</time></a></article></div></div>`;
  if (app !== "new")
    return `${style}<div id="app"><main><div data-testid="primaryColumn"><section role="region"><div>${old(10, "carol", "Question")}${old(20, "Alice", 'See <a href="https://x.com/bob/status/5">this</a>', 'tabindex="-1"')}<div data-testid="cellInnerDiv" id="composer">Post your reply</div>${old(21, "Alice", "Her thread")}${old(30, "bob", "A comment")}${old(31, "Alice", "Her answer")}${old(40, "dave", "Another comment")}<div data-testid="cellInnerDiv" id="more"><button>Show replies</button></div><div data-testid="cellInnerDiv" id="discover"><h2>Discover more</h2></div>${old(50, "Alice", "Recommended")}</div></section></div><div data-testid="sidebarColumn"><div aria-label="Trending"><div><div><form role="search"><input aria-label="Sidebar search" /></form></div><div id="news">Today's News</div><section role="region" id="trending">What's happening</section></div></div></div></main></div>`;
  const post = (id, handle, text) =>
    `<div data-navigation-stop tabindex="0" data-href="/${handle}/status/${id}" id="post-${id}"><article>@${handle}<div>${text}</div></article></div>`;
  const row = (index, content) => `<li data-index="${index}">${content}</li>`;
  return `${style}<div id="app"><main><div><div id="urt:conversation:20:1"><ul>${row(0, post(10, "carol", "Question"))}${row(1, '<div data-navigation-stop tabindex="-1" id="post-20"><article>@Alice<div>See <a href="/bob/status/5">this</a></div><a href="/Alice/status/20">Now</a></article></div>')}${row(2, '<div id="composer">Post your reply</div>')}${row(3, `<div>${post(21, "Alice", "Her thread")}</div>`)}${row(4, `<div>${post(30, "bob", "A comment")}${post(31, "Alice", "Her answer")}</div>`)}${row(5, `<div>${post(40, "dave", "Another comment")}</div>`)}${row(6, '<button id="more">Show replies</button>')}${row(7, `<div><div id="discover"><h2>Discover more</h2></div>${post(50, "Alice", "Recommended")}</div>`)}</ul></div></div></main><aside><div><div><div><form role="search"><input aria-label="Sidebar search" /></form></div><section id="news"><a href="/i/trending/1">Today's News</a></section><section id="trending"><a href="/explore">Show more</a></section></div></div></aside></div>`;
}
// Alice's profile, with one of her posts and one by Bob that she reposted. The
// section also holds her name and tabs, which must not disappear with the posts.
function xProfilePage(app) {
  const post = (id, handle) => {
    const article = `<article>@${handle}<div>Post ${id}</div><a href="/${handle}/status/${id}"><time>Now</time></a></article>`;
    return app === "new"
      ? `<li data-index="${id}"><div data-href="/${handle}/status/${id}" id="post-${id}">${article}</div></li>`
      : `<div data-testid="cellInnerDiv" id="post-${id}">${article}</div>`;
  };
  const posts = post(20, "Alice") + post(30, "bob");
  const header = `<h2 id="name">Alice</h2><div role="tablist" id="tabs"><a role="tab" href="/Alice/media">Media</a></div>`;
  const main =
    app === "new"
      ? `<section aria-labelledby="name">${header}<div id="urt:user:1"><ul>${posts}</ul></div></section>`
      : `<div data-testid="primaryColumn">${header}<section role="region">${posts}</section></div>`;
  return `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>X profile fixture</title><style>body{margin:0;font:16px system-ui}ul{margin:0;padding:0;list-style:none}article{padding:16px}</style><div id="app"><main>${main}</main></div>`;
}
// Alice's channel, next to the home feed that YouTube is about to remove.
function youtubeChannelPage(host) {
  const header = `<h1 id="name">Alice</h1><div id="tabs"><a href="/@alice/videos">Videos</a></div>`;
  const videos = `<a href="/watch?v=1">A video</a>`;
  return `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Channel fixture</title><style>body{margin:0;font:16px system-ui}</style>${
    host.startsWith("m.")
      ? `<ytm-browse><div class="tab-content" tab-identifier="FEwhat_to_watch"><div class="rich-grid-renderer-contents" id="home">${videos}</div></div></ytm-browse><ytm-browse>${header}<div class="tab-content" tab-title="Home"><ytm-section-list-renderer id="videos">${videos}</ytm-section-list-renderer></div></ytm-browse>`
      : `<ytd-browse page-subtype="home" id="home">${videos}</ytd-browse><ytd-browse page-subtype="channels">${header}<ytd-two-column-browse-results-renderer id="videos">${videos}</ytd-two-column-browse-results-renderer></ytd-browse>`
  }`;
}
// A post or video by Alice with her own comment and others'.
function commentsPage(host, layout) {
  const style = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Comments fixture</title><style>body{margin:0;font:16px system-ui}ul{margin:0;padding:0;list-style:none}a{margin-right:8px}</style>`;
  if (host.includes("instagram")) {
    const comment = (id, handle, tag, reply = "") =>
      `<${tag} id="c-${id}"><div><a href="/${handle}/">${handle}</a>Comment ${id}<div><a href="/p/Post1/c/${id}/${reply}"><time>1h</time></a><button>Reply</button></div></div></${tag}>`;
    const rows = (tag) =>
      `${comment(1, "bob", tag)}${comment(2, "alice", tag)}${comment(3, "dave", tag)}<${tag} id="loader">Loading</${tag}>`;
    const caption = `<a href="/alice/">alice</a>The caption mentions <a href="/bob/">bob</a>`;
    if (layout === "list")
      return `${style}<main><article><div><a href="/tagged/">tagged</a></div><header><a href="/alice/">alice</a></header><ul><li id="caption"><h2>${caption}</h2><time>2h</time></li>${rows("li")}</ul><section id="actions"><button>Like</button></section><a href="/p/Post1/"><time>2h</time></a><form id="composer"><textarea></textarea></form></article></main>`;
    const body =
      layout === "single"
        ? `<div>${comment(1, "bob", "div")}</div>`
        : rows("div");
    return `${style}<main>Profile</main><div role="dialog"><button id="close">Close</button><div><div id="caption">${caption}<a href="/p/Post1/"><time>2h</time></a></div><div>${body}</div><section id="actions"><button>Like</button></section><div id="composer"><textarea></textarea></div></div></div>`;
  }
  if (host.startsWith("m."))
    return `${style}<div id="video">Video</div><ytm-item-section-renderer><ytm-comments-entry-point-header-renderer id="c-1">A comment</ytm-comments-entry-point-header-renderer></ytm-item-section-renderer>`;
  const thread = (id, handle) =>
    `<ytd-comment-thread-renderer id="c-${id}"><ytd-comment-view-model><a id="author-text" href="/@${handle}">@${handle}</a>Comment ${id}</ytd-comment-view-model><div id="replies">Replies</div></ytd-comment-thread-renderer>`;
  return `${style}<div id="video">Video</div><ytd-video-owner-renderer><a href="/@Alice">Alice</a></ytd-video-owner-renderer><div id="comment-teaser">A comment</div><ytd-comments id="comments"><ytd-item-section-renderer><div id="header">3 comments</div><div id="contents">${thread(2, "alice")}${thread(1, "bob")}${thread(3, "dave")}<ytd-continuation-item-renderer id="loader">Loading</ytd-continuation-item-renderer></div></ytd-item-section-renderer></ytd-comments>`;
}
try {
  const extension = resolve("dist/chrome");
  context = await chromium.launchPersistentContext(join(temp, "browser"), {
    channel: "chromium",
    headless: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
    ],
    viewport: { width: 390, height: 740 },
  });
  const worker =
    context.serviceWorkers()[0] ||
    (await context.waitForEvent("serviceworker"));
  const extensionOrigin =
    new URL(worker.url()).origin === "null"
      ? worker.url().split("/").slice(0, 3).join("/")
      : new URL(worker.url()).origin;
  cfg.origins.push(extensionOrigin);
  context.on("request", (request) => {
    try {
      const url = new URL(request.url());
      if (url.origin === cfg.origin && url.pathname.startsWith("/api/"))
        apiRequests.push(url.pathname);
    } catch {}
  });
  const popup = await context.newPage();
  const errors = [];
  popup.on("pageerror", (error) => errors.push(error.message));
  await popup.goto(extensionOrigin + "/popup.html");
  await eventually(
    () =>
      popup
        .locator(".site")
        .count()
        .then((n) => n === 3),
    "popup ready",
  );
  await checkTouchLayout(popup, "disconnected");
  assert.equal(await popup.locator("header, nav, footer, img, svg").count(), 0);
  assert.match(await popup.locator("#version").textContent(), /\.41$/);
  const downloadsPromise = context.waitForEvent("page");
  await popup.getByRole("link", { name: "Download / update" }).click();
  const downloads = await downloadsPromise;
  await downloads.waitForLoadState();
  assert.equal(downloads.url(), cfg.origin + "/downloads");
  assert.equal(
    await downloads
      .getByRole("link", { name: "Download for Chrome", exact: true })
      .getAttribute("href"),
    "https://github.com/matixlol/scrollock/releases/latest/download/scrollock-chrome.zip",
  );
  for (const width of [320, 390, 1280]) {
    await downloads.setViewportSize({ width, height: 900 });
    assert.equal(
      await downloads.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
      `download instructions fit ${width}px without horizontal overflow`,
    );
  }
  await downloads.setViewportSize({ width: 390, height: 900 });
  await checkAppearance(downloads, "body", "scrollock-downloads");
  await downloads.close();
  await checkAppearance(popup, "html", "popup");
  await popup
    .locator("body")
    .screenshot({ path: join(artifacts, "scrollock-locked.png") });
  await popup.locator("#x button").click();
  await eventually(
    () =>
      popup
        .locator("#status")
        .textContent()
        .then((t) => t.includes("Connect Telegram")),
    "login required",
  );
  // No traffic reaches these services. Fixture HTML uses their real origins so
  // Chrome itself applies manifest matching and injects isolated content scripts.
  await context.route(
    /^https:\/\/(www\.|m\.)?(x\.com|instagram\.com|youtube\.com)\//,
    (route) => {
      const host = new URL(route.request().url()).hostname;
      const feed = "<h1>Fixture feed</h1><p>A stream of posts</p>";
      const content = host.includes("x.com")
        ? `<main data-testid="primaryColumn"><header><input aria-label="Search" /></header><section role="region" id="feed">${feed}</section></main><aside data-testid="sidebarColumn"><div aria-label="Trending"><div><div><form role="search"><input aria-label="Sidebar search" /></form></div><div id="news"><h2 role="heading">Today's News</h2></div><section role="region" id="trending">What's happening</section></div></div></aside>`
        : host.includes("instagram")
          ? `<main><div><div style="display:flex"><article id="feed">${feed}</article></div></div></main>`
          : host === "www.youtube.com"
            ? `<header><input aria-label="Search" /></header><ytd-browse id="feed">${feed}</ytd-browse>`
            : `<ytm-browse><header><input aria-label="Search" /></header><div class="rich-grid-renderer-contents" id="feed">${feed}</div></ytm-browse>`;
      const { pathname, searchParams } = new URL(route.request().url());
      if (host.includes("x.com") && pathname.includes("/status/"))
        return route.fulfill({
          contentType: "text/html",
          body: xPostPage(searchParams.get("app")),
        });
      if (host.includes("x.com") && pathname === "/Alice")
        return route.fulfill({
          contentType: "text/html",
          body: xProfilePage(searchParams.get("app")),
        });
      if (host.includes("youtube.com") && pathname === "/@alice")
        return route.fulfill({
          contentType: "text/html",
          body: youtubeChannelPage(host),
        });
      if (searchParams.has("comments"))
        return route.fulfill({
          contentType: "text/html",
          body: commentsPage(host, searchParams.get("comments")),
        });
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Social-site fixture</title><style>body{margin:0;font:16px system-ui}nav,header{padding:16px}nav{display:flex;gap:24px}a{color:#203a30}</style></head><body><div id="app"><nav><a href="/messages">Messages</a><a href="/profile">Profile</a><button onclick="this.textContent='Clicked'">Compose</button></nav>${content}<ytd-watch-next-secondary-results-renderer>Recommended videos</ytd-watch-next-secondary-results-renderer></div></body></html>`,
      });
    },
  );
  const pages = {};
  for (const [site, url] of Object.entries({
    x: "https://x.com/home",
    instagram: "https://www.instagram.com/",
    youtube: "https://m.youtube.com/",
  })) {
    const page = await context.newPage();
    pages[site] = page;
    await page.goto(url);
    await eventually(
      () => page.locator("html[data-scrollock-blocked]").count(),
      site + " blocked",
    );
    assert.equal(await page.locator("#feed").isVisible(), false);
    if (site === "x") {
      assert.equal(await page.locator("#news").isVisible(), false);
      assert.equal(await page.locator("#trending").isVisible(), false);
      await page
        .getByRole("textbox", { name: "Sidebar search" })
        .fill("search stays usable");
    }
    await page.getByRole("button", { name: "Compose" }).click();
    assert.equal(await page.getByText("Clicked", { exact: true }).count(), 1);
    if (site !== "instagram") {
      await page
        .getByRole("textbox", { name: "Search", exact: true })
        .fill("a friend");
      assert.equal(
        await page
          .getByRole("textbox", { name: "Search", exact: true })
          .inputValue(),
        "a friend",
      );
    }
    await page.getByRole("link", { name: "Messages" }).click();
    await eventually(
      () => page.locator("#feed").isVisible(),
      "messages usable",
    );
    assert.equal(await page.locator("#scrollock-gate").count(), 0);
    await page.goto(url);
    await eventually(
      async () => !(await page.locator("#feed").isVisible()),
      "feed hidden again",
    );
    // Site re-renders must not resurrect the feed or accumulate notices.
    await page.locator("#feed").evaluate((feed) => {
      feed.replaceWith(feed.cloneNode(true));
      document.querySelector("#scrollock-gate").remove();
    });
    await eventually(
      () => page.locator("#scrollock-gate").count(),
      "notice restored",
    );
    assert.equal(await page.locator("#feed").isVisible(), false);
  }
  // Post pages reuse Instagram's feed containers. They must be visible both on
  // initial load from a shared link and after SPA navigation from a blocked feed.
  const linkedPost = await context.newPage();
  for (const path of [
    "/p/CxYz_123-AB/?igsh=shared-link&img_index=2",
    "/reel/DeXCHxZRPXu/?exln=MXNkZTY3b3M3NDFy",
    "/reels/CxYz_123-AB/?utm_source=ig_web_copy_link",
  ]) {
    await linkedPost.goto("https://www.instagram.com" + path);
    // Wait for the isolated content script's first render, even on allowed pages.
    await linkedPost.evaluate(
      () => new Promise((resolve) => setTimeout(resolve, 600)),
    );
    assert.equal(await linkedPost.locator("#feed").isVisible(), true, path);
    assert.equal(await linkedPost.locator("#scrollock-gate").count(), 0, path);
    assert.equal(
      await linkedPost.locator("[data-scrollock-feed]").count(),
      0,
      path,
    );
    await linkedPost.goto("https://www.instagram.com/reels/");
    await eventually(
      () => linkedPost.locator("#scrollock-gate").isVisible(),
      "Reels feed is blocked before opening a post",
    );
    await linkedPost.evaluate((path) => history.pushState({}, "", path), path);
    await eventually(
      () => linkedPost.locator("#feed").isVisible(),
      "SPA restores linked post " + path,
    );
    assert.equal(await linkedPost.locator("#scrollock-gate").count(), 0);
    assert.equal(await linkedPost.locator("[data-scrollock-feed]").count(), 0);
    assert.equal(
      await linkedPost.locator("html[data-scrollock-blocked]").count(),
      0,
    );
    await linkedPost.goBack();
    await eventually(
      () => linkedPost.locator("#scrollock-gate").isVisible(),
      "returning from a post relocks the Reels feed",
    );
    assert.equal(await linkedPost.locator("#feed").isVisible(), false);
  }
  await linkedPost.close();
  const channelPage = await context.newPage();
  for (const host of ["www", "m"]) {
    await channelPage.goto(`https://${host}.youtube.com/@alice`);
    await eventually(
      () => channelPage.locator("#scrollock-gate").isVisible(),
      host + " channel notice",
    );
    for (const id of ["name", "tabs"])
      assert.equal(await channelPage.locator("#" + id).isVisible(), true, id);
    await channelPage.screenshot({
      path: join(artifacts, `youtube-channel-${host}.png`),
    });
    // The old page is still there after the address changes to a video.
    for (const path of ["/@alice", "/watch?v=1"]) {
      await channelPage.evaluate((path) => {
        history.pushState({}, "", path);
        document.body.append(document.createElement("progress"));
      }, path);
      await channelPage.evaluate(
        () => new Promise((ok) => setTimeout(ok, 600)),
      );
      for (const id of ["home", "videos"])
        assert.equal(
          await channelPage.locator("#" + id).isVisible(),
          false,
          `${host} ${id} hidden on ${path}`,
        );
    }
  }
  await channelPage.close();
  const commentPages = [
    {
      name: "instagram-list",
      url: "https://www.instagram.com/p/Post1/?comments=list",
      visible: ["caption", "c-2", "actions", "composer"],
      hidden: ["c-1", "c-3", "loader"],
    },
    {
      name: "instagram-dialog",
      url: "https://www.instagram.com/alice/p/Post1/?comments=dialog",
      visible: ["close", "caption", "c-2", "actions", "composer"],
      hidden: ["c-1", "c-3", "loader"],
    },
    {
      name: "instagram-single",
      url: "https://www.instagram.com/p/Post1/?comments=single",
      visible: ["close", "caption", "actions", "composer"],
      hidden: ["c-1"],
    },
    {
      name: "youtube",
      url: "https://www.youtube.com/watch?v=abc&comments=1",
      visible: ["video", "c-2"],
      hidden: ["c-1", "c-3", "loader", "comment-teaser"],
    },
    {
      name: "youtube-mobile",
      url: "https://m.youtube.com/watch?v=abc&comments=1",
      visible: ["video"],
      hidden: ["c-1"],
    },
  ];
  const commented = await context.newPage();
  for (const { name, url, visible, hidden } of commentPages) {
    await commented.goto(url);
    await eventually(
      () => commented.locator("#scrollock-gate").isVisible(),
      name + " comments notice",
    );
    for (const id of visible)
      assert.equal(
        await commented.locator("#" + id).isVisible(),
        true,
        `${name} shows ${id}`,
      );
    for (const id of hidden)
      assert.equal(
        await commented.locator("#" + id).isVisible(),
        false,
        `${name} hides ${id}`,
      );
    await commented.screenshot({
      path: join(artifacts, `comments-${name}.png`),
    });
  }
  await commented.close();
  // Only the opened post's author is visible below it, in both X web apps.
  const xPost = await context.newPage();
  await xPost.setViewportSize({ width: 600, height: 740 });
  for (const path of [
    "/Alice/status/20",
    "/i/status/20",
    "/Alice/status/20?app=new",
    "/i/status/20?app=new",
  ]) {
    await xPost.goto("https://x.com" + path);
    await eventually(
      () => xPost.locator("#scrollock-gate").isVisible(),
      "comments notice on " + path,
    );
    for (const id of ["post-10", "post-20", "composer", "post-21", "post-31"])
      assert.equal(await xPost.locator("#" + id).isVisible(), true, path + id);
    for (const id of [
      "post-30",
      "post-40",
      "more",
      "discover",
      "post-50",
      "news",
      "trending",
    ])
      assert.equal(await xPost.locator("#" + id).isVisible(), false, path + id);
    await xPost
      .getByRole("textbox", { name: "Sidebar search" })
      .fill("search stays usable");
    // X unmounts the opened post when it scrolls away. Posts above it stay.
    await xPost.evaluate(() => {
      const row = document
        .querySelector("#post-20")
        .closest("li, [data-testid=cellInnerDiv]");
      const above = row.previousElementSibling.cloneNode(true);
      above.innerHTML = above.innerHTML
        .replaceAll("/10", "/9")
        .replaceAll("post-10", "post-9");
      row.parentElement.prepend(above);
      row.remove();
    });
    await xPost.evaluate(() => new Promise((ok) => setTimeout(ok, 600)));
    assert.equal(await xPost.locator("#post-9").isVisible(), true, path);
    assert.equal(await xPost.locator("#post-30").isVisible(), false, path);
    await xPost.reload();
    await eventually(
      () => xPost.locator("#scrollock-gate").isVisible(),
      "comments notice after reload",
    );
    await xPost.screenshot({
      path: join(
        artifacts,
        `x-comments-${path.includes("new") ? "new" : "old"}.png`,
      ),
    });
  }
  // A photo opened over a profile or search must not hide the page behind it.
  await xPost.evaluate(() =>
    history.pushState({}, "", "/Alice/status/20/photo/1"),
  );
  await xPost.reload();
  await xPost.evaluate(() => new Promise((ok) => setTimeout(ok, 600)));
  assert.equal(await xPost.locator("#post-30").isVisible(), true);
  // X changes the address before it replaces the page. The posts of the page
  // being left must stay hidden, and not count as part of the opened post.
  for (const app of ["old", "new"]) {
    await xPost.goto("https://x.com/Alice?app=" + app);
    await eventually(
      () => xPost.locator("#scrollock-gate").isVisible(),
      app + " profile notice",
    );
    for (const id of ["name", "tabs"])
      assert.equal(await xPost.locator("#" + id).isVisible(), true, app + id);
    for (const id of ["post-20", "post-30"])
      assert.equal(await xPost.locator("#" + id).isVisible(), false, app + id);
    await xPost.screenshot({ path: join(artifacts, `x-profile-${app}.png`) });
    await xPost.evaluate(() => {
      history.pushState({}, "", "/Alice/status/20" + location.search);
      document.body.append(document.createElement("progress"));
    });
    await xPost.evaluate(() => new Promise((ok) => setTimeout(ok, 600)));
    for (const id of ["post-20", "post-30"])
      assert.equal(
        await xPost.locator("#" + id).isVisible(),
        false,
        `${app} ${id} stays hidden while the next page loads`,
      );
    await xPost.evaluate(async () => {
      const html = await (await fetch(location.href)).text();
      const next = new DOMParser().parseFromString(html, "text/html");
      document.querySelector("main").replaceWith(next.querySelector("main"));
    });
    await eventually(
      () => xPost.locator("#post-20").isVisible(),
      app + " opened post appears",
    );
    assert.equal(await xPost.locator("#post-31").isVisible(), true);
    assert.equal(await xPost.locator("#post-30").isVisible(), false);
  }
  await xPost.close();
  await pages.x.screenshot({
    path: join(artifacts, "scrollock-feed-paused.png"),
  });
  await checkAppearance(pages.x, "#scrollock-gate", "feed");
  await clickInlineUnblock(pages.x);
  for (const colorScheme of ["light", "dark"]) {
    await pages.x.emulateMedia({ colorScheme });
    await pages.x.screenshot({
      path: join(artifacts, `inline-form-${colorScheme}.png`),
      fullPage: true,
    });
  }
  await pages.x.emulateMedia({ colorScheme: "light" });
  await pages.x.evaluate(() => {
    window.shortcuts = [];
    for (const target of [window, document]) {
      for (const capture of [true, false]) {
        for (const type of ["keydown", "keypress", "keyup"]) {
          target.addEventListener(
            type,
            (event) => {
              if (event.key === "n") {
                window.shortcuts.push(type);
                event.preventDefault();
              }
            },
            capture,
          );
        }
      }
    }
  });
  await fillInline(pages.x, 5, "not authenticated yet");
  assert.deepEqual(await pages.x.evaluate(() => window.shortcuts), []);
  await pages.x.getByRole("button", { name: "Compose" }).click();
  await pages.x.keyboard.press("n");
  assert.ok(
    (await pages.x.evaluate(() => window.shortcuts)).length > 0,
    "site shortcuts still work outside the gate",
  );
  await submitInline(pages.x);
  assert.equal(await pages.x.locator("#feed").isVisible(), false);
  const desktop = await context.newPage();
  for (const path of ["/", "/feed/subscriptions", "/feed/history"]) {
    await desktop.goto("https://www.youtube.com" + path);
    await eventually(
      () => desktop.locator("#scrollock-gate").isVisible(),
      path,
    );
    assert.equal(await desktop.locator("#feed").isVisible(), false);
    await desktop.getByRole("textbox", { name: "Search" }).fill("music");
  }
  await desktop.evaluate(() =>
    history.pushState({}, "", "/results?search_query=music"),
  );
  await eventually(
    () => desktop.locator("#feed").isVisible(),
    "desktop search accessible",
  );
  assert.equal(await desktop.locator("#scrollock-gate").count(), 0);
  await desktop.close();
  const loginPromise = context.waitForEvent("page");
  await popup.locator("#connect").click();
  const login = await loginPromise;
  await login.waitForLoadState();
  await checkAppearance(login, "body", "login");
  await login.screenshot({ path: join(artifacts, "scrollock-mock-login.png") });
  await login.getByRole("button", { name: "Authorize fixture user" }).click();
  await login.getByRole("heading", { name: "Telegram authorized" }).waitFor();
  assert.equal(await login.title(), "Telegram authorized · Scrollock");
  assert.equal(
    await login.locator(".card > p").first().textContent(),
    "Return to the Scrollock extension to finish connecting.",
  );
  for (const width of [320, 390, 1280]) {
    await login.setViewportSize({ width, height: 740 });
    assert.equal(
      await login.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
      `authorized page fits ${width}px without horizontal overflow`,
    );
  }
  await login.setViewportSize({ width: 390, height: 740 });
  await checkAppearance(login, "body", "scrollock-authorized");
  await eventually(
    () =>
      popup
        .locator("#identity")
        .textContent()
        .then((t) => t.includes("Fixture User")),
    "Telegram pairing completes without a second click",
  );
  await checkTouchLayout(popup, "connected");

  // Reconnect with an invalid saved token and an existing user. The old UI
  // falsely claimed to be connected and never collected the replacement token.
  await worker.evaluate(async () => {
    const { session } = await chrome.storage.local.get("session");
    session.token = "expired-session";
    await chrome.storage.local.set({ session });
  });
  const reconnectPromise = context.waitForEvent("page");
  await popup.getByRole("button", { name: "Reconnect", exact: true }).click();
  const reconnect = await reconnectPromise;
  await reconnect.waitForLoadState();
  await eventually(
    () =>
      popup
        .locator("#identity")
        .textContent()
        .then((text) => text === "Telegram login pending"),
    "reconnect shows pending, not the stale connected identity",
  );
  assert.equal(await popup.locator("#connect").textContent(), "Check login");
  assert.equal(
    await popup.locator("#connection-copy").textContent(),
    "Finish login, then return here.",
  );
  await popup.screenshot({
    path: join(artifacts, "scrollock-reconnect-pending.png"),
    fullPage: true,
  });
  await popup.goto("about:blank");
  await reconnect
    .getByRole("button", { name: "Authorize fixture user" })
    .click();
  await popup.goto(extensionOrigin + "/popup.html");
  await eventually(
    () =>
      popup
        .locator("#identity")
        .textContent()
        .then((text) => text === "Connected as Fixture User"),
    "reopening the popup collects the new Telegram session automatically",
  );
  assert.equal(
    await worker.evaluate(async () => {
      const { session, pair } = await chrome.storage.local.get([
        "session",
        "pair",
      ]);
      return !!session.token && session.token !== "expired-session" && !pair;
    }),
    true,
    "reconnect replaces the rejected token and consumes the pairing",
  );

  // Popup validation must never create a lease. The form is intentionally kept
  // open and retains user input while the one-second state refresh runs.
  const reportsBeforeValidation = (
    await (await fetch(cfg.origin + "/__mock/messages")).json()
  ).messages.length;
  await openPopupForm(popup, "x");
  assert.equal(await popup.locator("#x button").isVisible(), false);
  const timer = popup.locator("#minutes");
  await timer.scrollIntoViewIfNeeded();
  const box = await timer.boundingBox();
  const y = box.y + box.height / 2;
  await popup.mouse.move(box.x + 46, y);
  await popup.mouse.down();
  assert.equal(await timer.inputValue(), "5");
  await popup.mouse.move(box.x + box.width + 25, y, { steps: 12 });
  assert.equal(
    await timer.inputValue(),
    "60",
    "drag right and beyond surface clamps to 60",
  );
  await popup.mouse.move(box.x + 46 + (box.width - 92) * 0.25, y, { steps: 8 });
  assert.equal(
    await timer.inputValue(),
    "20",
    "drag left selects intermediate duration",
  );
  await popup.mouse.move(box.x - 25, y, { steps: 8 });
  assert.equal(
    await timer.inputValue(),
    "5",
    "drag left of surface clamps to 5",
  );
  await popup.mouse.up();
  await setMinutes(popup, timer, 20);
  const pill = await popup.locator(".scrollock-timer output").boundingBox();
  await popup.mouse.move(pill.x + pill.width - 5, y);
  await popup.mouse.down();
  assert.equal(
    await timer.inputValue(),
    "20",
    "grabbing the pill edge does not jump",
  );
  await popup.mouse.up();
  await popup.locator("#reason").fill("Finish release notes exactly");
  await new Promise((ok) => setTimeout(ok, 1200));
  assert.equal(await popup.locator("#unlock-form").isVisible(), true);
  assert.equal(await popup.locator("#minutes").inputValue(), "20");
  assert.equal(
    await popup.locator("#reason").inputValue(),
    "Finish release notes exactly",
  );
  await checkAppearance(popup, "html", "popup-expanded-form");
  await popup.locator("#reason").fill("   ");
  await popup.locator('#unlock-form button[type="submit"]').click();
  assert.match(await popup.locator("#status").textContent(), /brief reason/i);
  assert.equal(await popup.locator("#unlock-form").isVisible(), true);
  assert.equal(await popup.locator("#reason").inputValue(), "   ");
  await popup.locator("#cancel").click();
  assert.equal(await popup.locator("#unlock-form").isHidden(), true);
  assert.equal(
    (await (await fetch(cfg.origin + "/__mock/messages")).json()).messages
      .length,
    reportsBeforeValidation,
  );
  assert.equal(await popup.locator("#x button").isVisible(), true);
  await fillInline(pages.x, 20, "Finish release notes exactly");
  await pages.x.keyboard.press("Enter");
  await eventually(
    () => pages.x.locator("html[data-scrollock-unlocked]").count(),
    "X unlock",
  );
  assert.equal(await pages.x.locator("#feed").isVisible(), true);
  assert.equal(await pages.x.locator("#news").isVisible(), true);
  assert.equal(await pages.x.locator("#trending").isVisible(), true);
  const unlockedPost = await context.newPage();
  for (const app of ["old", "new"]) {
    await unlockedPost.goto("https://x.com/Alice/status/20?app=" + app);
    await eventually(
      () => unlockedPost.locator("#post-40").isVisible(),
      "a break shows comments",
    );
    assert.equal(await unlockedPost.locator("#scrollock-gate").count(), 0);
    assert.equal(await unlockedPost.locator("#trending").isVisible(), true);
    await unlockedPost.goto("https://x.com/Alice?app=" + app);
    await eventually(
      () => unlockedPost.locator("#post-30").isVisible(),
      "a break shows profile posts",
    );
  }
  await unlockedPost.close();
  assert.equal(await pages.instagram.locator("#feed").isVisible(), false);
  await eventually(
    () =>
      popup
        .getByRole("button", { name: "Block X / Twitter", exact: true })
        .count(),
    "popup reflects inline unblock",
  );
  // A page cannot choose another site or invoke privileged extension actions.
  const crossSiteError = await worker.evaluate(async () => {
    const sender = {
      url: "https://x.com/home",
      tab: { url: "https://x.com/home" },
    };
    try {
      await handle({ type: "unlock", site: "instagram" }, sender);
    } catch (error) {
      return error.message;
    }
  });
  assert.match(crossSiteError, /duration|minutes|reason/i);
  assert.equal(await pages.instagram.locator("#feed").isVisible(), false);
  for (const type of ["pair", "poll", "lock"]) {
    const error = await worker.evaluate(async (type) => {
      try {
        await handle(
          { type, site: "x" },
          { url: "https://x.com/home", tab: { url: "https://x.com/home" } },
        );
      } catch (error) {
        return error.message;
      }
    }, type);
    assert.equal(error, "Use the extension popup");
  }
  await popup
    .locator("body")
    .screenshot({ path: join(artifacts, "scrollock-active.png") });
  await pages.x.evaluate(() =>
    history.pushState({}, "", "/alice/status/123?private=secret"),
  );
  await new Promise((ok) => setTimeout(ok, 500));
  await pages.x.reload();
  await eventually(
    () => pages.x.locator("html[data-scrollock-unlocked]").count(),
    "unlock survives reload",
  );
  await popup
    .getByRole("button", { name: "Block X / Twitter", exact: true })
    .click();
  await pages.x.goto("https://x.com/home");
  await eventually(
    () => pages.x.locator("html[data-scrollock-blocked]").count(),
    "manual lock",
  );

  for (const site of ["instagram", "youtube"]) {
    await submitPopupForm(popup, site, 5, `Check ${site} intentionally`);
    await eventually(
      () => pages[site].locator("html[data-scrollock-unlocked]").count(),
      site + " unlock",
    );
  }
  for (const host of ["www", "m"]) {
    const page = await context.newPage();
    await page.goto(`https://${host}.youtube.com/@alice`);
    await eventually(
      () => page.locator("#videos").isVisible(),
      host + " break shows channel videos",
    );
    await page.close();
  }
  for (const { name, url } of commentPages) {
    const page = await context.newPage();
    await page.goto(url);
    await eventually(
      () => page.locator("#c-1").isVisible(),
      name + " break shows comments",
    );
    assert.equal(await page.locator("#scrollock-gate").count(), 0, name);
    await page.close();
  }
  const second = await context.newPage();
  await second.goto("https://www.instagram.com/");
  await eventually(
    () => second.locator("html[data-scrollock-unlocked]").count(),
    "cross-tab lease",
  );
  await popup.close();
  await eventually(
    () => pages.instagram.locator("html[data-scrollock-blocked]").count(),
    "automatic expiry with popup closed",
  );
  await eventually(
    () => second.locator("html[data-scrollock-blocked]").count(),
    "cross-tab expiry",
  );
  await eventually(
    () => pages.youtube.locator("html[data-scrollock-blocked]").count(),
    "YouTube expiry",
  );

  await pages.youtube.goto("https://m.youtube.com/watch?v=private");
  assert.equal(await pages.youtube.locator("#feed").isVisible(), true);
  assert.equal(
    await pages.youtube
      .locator("ytd-watch-next-secondary-results-renderer")
      .isVisible(),
    false,
  );
  await pages.instagram.goto("https://www.instagram.com/direct/inbox/");
  assert.equal(await pages.instagram.locator("#feed").isVisible(), true);
  await pages.instagram.evaluate(() => history.pushState({}, "", "/reels/"));
  await eventually(
    () => pages.instagram.locator("html[data-scrollock-blocked]").count(),
    "SPA relock on reels",
  );
  await eventually(
    () => pages.instagram.locator("#scrollock-gate").isVisible(),
    "Reels notice is outside hidden content",
  );
  assert.equal(await pages.instagram.locator("#feed").isVisible(), false);
  await pages.instagram.getByRole("link", { name: "Profile" }).click();
  await eventually(
    () => pages.instagram.locator("#feed").isVisible(),
    "profile reachable from Reels",
  );

  reportingFails = true;
  const again = await context.newPage();
  await again.goto(extensionOrigin + "/popup.html");
  await submitPopupForm(again, "x", 5, "Test report failure");
  await eventually(
    () => again.locator("#status").textContent().then(Boolean),
    "report failure visible",
  );
  assert.equal(await pages.x.locator("#feed").isVisible(), false);
  await again
    .locator("body")
    .screenshot({ path: join(artifacts, "scrollock-report-failure.png") });
  reportingFails = false;
  await again.locator('#unlock-form button[type="submit"]').click();
  await eventually(
    () => pages.x.locator("html[data-scrollock-unlocked]").count(),
    "recovery after bot failure",
  );
  const secondX = await context.newPage();
  await secondX.goto("https://x.com/home");
  await eventually(
    () => secondX.locator("html[data-scrollock-unlocked]").count(),
    "second X tab unlocked",
  );
  await secondX.evaluate(() =>
    history.pushState({}, "", "/someone/status/456"),
  );
  await secondX.reload();
  await eventually(
    () => secondX.locator("html[data-scrollock-unlocked]").count(),
    "SPA and reload do not revoke lease",
  );
  const { messages } = await (
    await fetch(cfg.origin + "/__mock/messages")
  ).json();
  assert.ok(
    messages.includes(
      "Fixture User requested a 20-minute x unlock: Finish release notes exactly",
    ),
    `exact selected-duration report missing: ${JSON.stringify(messages)}`,
  );
  assert.ok(
    messages.includes(
      "Fixture User requested a 5-minute instagram unlock: Check instagram intentionally",
    ),
  );
  assert.ok(
    messages.includes(
      "Fixture User requested a 5-minute youtube unlock: Check youtube intentionally",
    ),
  );
  assert.ok(!messages.some((m) => /locked|\/feed|activity/i.test(m)));
  assert.ok(!messages.some((m) => /alice|secret|private|123/.test(m)));
  assert.equal(
    apiRequests.filter((path) => path === "/api/activity").length,
    0,
    "SPA navigation and reload never issue activity requests",
  );
  assert.deepEqual(errors, []);
  const storedBeforeUpdate = await worker.evaluate(() =>
    chrome.storage.local.get(["session", "leases"]),
  );
  execFileSync(process.execPath, ["scripts/build.mjs"], {
    env: {
      ...process.env,
      API_ORIGIN: cfg.origin,
      EXTENSION_BUILD_NUMBER: "42",
    },
    stdio: "inherit",
  });
  const extensionsPage = await context.newPage();
  await extensionsPage.goto("chrome://extensions");
  await extensionsPage.locator("extensions-toolbar #devMode").click();
  await extensionsPage.locator("extensions-item #dev-reload-button").click();
  const updatedPopup = await context.newPage();
  await updatedPopup.goto(extensionOrigin + "/popup.html");
  await eventually(
    () =>
      updatedPopup
        .locator("#identity")
        .textContent()
        .then((text) => text === "Connected as Fixture User"),
    "updating and reloading keeps the Telegram connection",
  );
  assert.match(await updatedPopup.locator("#version").textContent(), /\.42$/);
  assert.deepEqual(
    await updatedPopup.evaluate(() =>
      chrome.storage.local.get(["session", "leases"]),
    ),
    storedBeforeUpdate,
    "same-folder updates preserve the saved login and leases",
  );
  await updatedPopup.screenshot({
    path: join(artifacts, "scrollock-updated-popup.png"),
    fullPage: true,
  });
  console.log(
    "PASS: real Chrome extension + mock Telegram: downloads, same-folder update preserves login/leases, required unlock forms, validation, exact reports, login, isolation, SPA/reload privacy, cross-tab expiry, closed-popup expiry, manual lock, and bot failure.",
  );
  console.log(
    "Expiry uses a 15-second server test lease; unit tests assert selected production durations from 1 to 60 minutes.",
  );
  console.log("Mock reports:", JSON.stringify(messages, null, 2));
} finally {
  await context?.close();
  await new Promise((ok) => server.close(ok));
  await rm(temp, { recursive: true, force: true });
  execFileSync(process.execPath, ["scripts/build.mjs"], { stdio: "inherit" });
}
