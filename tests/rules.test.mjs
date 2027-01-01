import { test } from "node:test";
import assert from "node:assert/strict";
import "../extension/rules.js";
const { siteForHost, shortId, xPost, instagramPost, blockedRoute } =
  globalThis.ScrollockRules;
test("host matching cannot match lookalike domains", () => {
  assert.equal(siteForHost("m.youtube.com"), "youtube");
  assert.equal(siteForHost("evilx.com"), null);
  assert.equal(siteForHost("x.com.evil.com"), null);
});
test("feed routes block but direct links and messaging remain available", () => {
  for (const [site, path] of [
    ["x", "/home"],
    ["x", "/explore"],
    ["x", "/explore/tabs/news"],
    ["x", "/explorer"],
    ["x", "/jack"],
    ["x", "/jack/"],
    ["x", "/jack/with_replies"],
    ["x", "/jack/media"],
    ["x", "/i_am_jack"],
    ["x", "/i/trending/2007000000000000000"],
    ["instagram", "/"],
    ["instagram", "/reels/"],
    ["youtube", "/"],
    ["youtube", "/shorts/abc"],
    ["youtube", "/feed/subscriptions"],
    ["youtube", "/@alice"],
    ["youtube", "/@alice/videos"],
    ["youtube", "/channel/UC123/"],
    ["youtube", "/c/alice"],
    ["youtube", "/user/alice/shorts"],
  ])
    assert.ok(blockedRoute(site, path), site + path);
  for (const [site, path] of [
    ["x", "/messages/123"],
    ["x", "/user/status/123"],
    ["x", "/search"],
    ["x", "/search/"],
    ["x", "/i/chat"],
    ["x", "/notifications"],
    ["x", "/Settings/account"],
    ["x", "/compose/post"],
    ["x", "/jack/followers"],
    ["x", "/jack/status/20/quotes"],
    ["instagram", "/direct/inbox/"],
    ["instagram", "/p/abc/"],
    ["youtube", "/watch"],
    ["youtube", "/results"],
    ["youtube", "/@alice/live"],
    ["youtube", "/playlist"],
    ["youtube", "/channel"],
    ["instagram", "/alice/"],
  ])
    assert.equal(blockedRoute(site, path), false, site + path);
});
test("X post pages are recognized, but not the lists about a post", () => {
  const post = { handle: "alice", id: "123", viewer: false };
  assert.deepEqual(xPost("/alice/status/123"), post);
  assert.deepEqual(xPost("/alice/status/123/"), post);
  assert.deepEqual(xPost("/i/web/status/123"), { ...post, handle: "i" });
  assert.deepEqual(xPost("/alice/status/123/photo/1"), {
    ...post,
    viewer: true,
  });
  for (const path of ["/alice", "/alice/status/123/quotes", "/home"])
    assert.equal(xPost(path), null, path);
});
test("Instagram post pages are recognized with and without the author", () => {
  for (const path of [
    "/p/CxYz_1-AB/",
    "/some.one/p/CxYz_1-AB/",
    "/some.one/reel/CxYz_1-AB",
    "/reels/CxYz_1-AB/",
    "/p/CxYz_1-AB/comments/",
  ])
    assert.equal(instagramPost(path), true, path);
  for (const path of ["/", "/some.one/", "/some.one/reels/", "/direct/inbox/"])
    assert.equal(instagramPost(path), false, path);
});
test("Instagram post and reel permalinks stay accessible without unblocking feeds", () => {
  const reportedLink = new URL(
    "https://www.instagram.com/reel/DeXCHxZRPXu/?exln=MXNkZTY3b3M3NDFy",
  );
  assert.equal(blockedRoute("instagram", reportedLink.pathname), false);
  for (const path of [
    "/p/CxYz_123-AB",
    "/p/CxYz_123-AB/",
    "/reel/CxYz_123-AB",
    "/reel/CxYz_123-AB/",
    "/reels/CxYz_123-AB",
    "/reels/CxYz_123-AB/",
    "/reel/CxYz_123-AB/embed/",
    "/reel/CxYz_123-AB/embed/captioned/",
  ]) {
    for (const query of ["", "?igsh=shared-link&utm_source=ig_web_copy_link"]) {
      const url = new URL(path + query, "https://www.instagram.com");
      assert.equal(blockedRoute("instagram", url.pathname), false, url.href);
    }
  }
  for (const path of [
    "/",
    "/explore",
    "/explore/",
    "/explore/tags/music/",
    "/reel",
    "/reel/",
    "/reels",
    "/reels/",
    "/reels/audio/123/",
  ])
    assert.equal(blockedRoute("instagram", path), true, path);
});
test("opened YouTube shorts load while the Shorts feed stays blocked", () => {
  const link = new URL(
    "https://www.youtube.com/shorts/f9jYPLU8h3g?feature=share",
  );
  assert.equal(shortId(link.pathname), "f9jYPLU8h3g");
  const opened = new Set([shortId(link.pathname)]);
  assert.equal(blockedRoute("youtube", link.pathname, opened), false);
  assert.equal(blockedRoute("youtube", "/shorts/f9jYPLU8h3g/", opened), false);
  // The next short in the player was never opened directly.
  assert.equal(blockedRoute("youtube", "/shorts/CIb0cNKjUOo", opened), true);
  assert.equal(blockedRoute("youtube", link.pathname), true);
  for (const path of ["/shorts", "/shorts/", "/shorts/a/b"]) {
    assert.equal(shortId(path), null, path);
    assert.equal(blockedRoute("youtube", path, opened), true, path);
  }
});
