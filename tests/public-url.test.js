import test from "node:test";
import assert from "node:assert/strict";
import { withPublicUrls, publicBaseUrl, snapshotPublicUrlsEnabled } from "../src/public-url.js";

const PREV = process.env.PUBLIC_BASE_URL;
const PREV_SNAP = process.env.SNAPSHOT_PUBLIC_URLS;

function setBase(v) {
  if (v === undefined) delete process.env.PUBLIC_BASE_URL;
  else process.env.PUBLIC_BASE_URL = v;
}

function setSnapshotUrls(v) {
  if (v === undefined) delete process.env.SNAPSHOT_PUBLIC_URLS;
  else process.env.SNAPSHOT_PUBLIC_URLS = v;
}

test("no PUBLIC_BASE_URL: entries are returned unchanged", () => {
  setBase(undefined);
  const entries = ["/files/proj/renders/a.mp4", "/files/proj/snapshots/f.png"];
  assert.deepEqual(withPublicUrls(entries), entries);
});

test("renders/ entries get a URL rooted at the workspace with encoded segments", () => {
  setBase("https://files.example.net");
  const out = withPublicUrls([
    "/files/proj/renders/a b & x=1 ünïcode.mp4",
    "/files/proj/renders/frames/f_000001.png",
  ]);
  assert.deepEqual(out[0], {
    path: "/files/proj/renders/a b & x=1 ünïcode.mp4",
    url: "https://files.example.net/files/proj/renders/a%20b%20%26%20x%3D1%20%C3%BCn%C3%AFcode.mp4",
  });
  assert.equal(out[1].url, "https://files.example.net/files/proj/renders/frames/f_000001.png");
});

test("snapshots/ entries get a url alongside renders/ by default (SNAPSHOT_PUBLIC_URLS on)", () => {
  setBase("https://files.example.net");
  setSnapshotUrls(undefined);
  assert.equal(snapshotPublicUrlsEnabled(), true);
  const out = withPublicUrls([
    "/files/proj/snapshots/frame-02-at-76.58s.png",
    "/files/proj/snapshots/contact-sheet.jpg",
  ]);
  assert.deepEqual(out[0], {
    path: "/files/proj/snapshots/frame-02-at-76.58s.png",
    url: "https://files.example.net/files/proj/snapshots/frame-02-at-76.58s.png",
  });
  assert.equal(out[1].url, "https://files.example.net/files/proj/snapshots/contact-sheet.jpg");
  setSnapshotUrls(PREV_SNAP);
  setBase(PREV);
});

test("SNAPSHOT_PUBLIC_URLS=false: only renders/ get a url", () => {
  setBase("https://files.example.net");
  for (const kill of ["false", "0", "no", "off", "FALSE"]) {
    setSnapshotUrls(kill);
    assert.equal(snapshotPublicUrlsEnabled(), false);
    const in2 = ["/files/proj/snapshots/shot_1.png", "/files/proj/renders/a.mp4"];
    const out = withPublicUrls(in2);
    assert.equal(typeof out[0], "string");
    assert.equal(out[1].url, "https://files.example.net/files/proj/renders/a.mp4");
  }
  setSnapshotUrls(PREV_SNAP);
});

test("assets, sources, the plain renders dir and non-entries NEVER get a url", () => {
  setBase("https://files.example.net");
  setSnapshotUrls(undefined);
  const in2 = [
    "/files/proj/index.html",
    "/files/proj/assets/logo.png",
    "/files/proj/snapshots",
    "/files/proj/renders",
    "not-a-file-entry",
  ];
  const out = withPublicUrls(in2);
  for (let i = 0; i < in2.length; i++) {
    assert.equal(typeof out[i], "string");
    assert.equal(out[i], in2[i]);
  }
  setSnapshotUrls(PREV_SNAP);
});

test("trailing slashes are stripped from PUBLIC_BASE_URL", () => {
  setBase("https://files.example.net///");
  assert.equal(publicBaseUrl(), "https://files.example.net");
  const [entry] = withPublicUrls(["/files/p/renders/v.mp4"]);
  assert.equal(entry.url, "https://files.example.net/files/p/renders/v.mp4");
  setBase(undefined);
});

test("filename with literal % round-trips through one decode", () => {
  setBase("https://files.example.net");
  const [entry] = withPublicUrls(["/files/p/renders/100% done.mp4"]);
  const u = new URL(entry.url);
  assert.equal(decodeURIComponent(u.pathname), "/files/p/renders/100% done.mp4");
  setBase(undefined);
});

test("non-string entries stay untouched", () => {
  setBase("https://files.example.net");
  assert.deepEqual(
    withPublicUrls([{ path: "/files/p/renders/x.mp4" }]),
    [{ path: "/files/p/renders/x.mp4" }]
  );
  setBase(undefined);
});

// restore env for subsequent test files if run in-process
if (PREV === undefined) delete process.env.PUBLIC_BASE_URL;
else process.env.PUBLIC_BASE_URL = PREV;
if (PREV_SNAP === undefined) delete process.env.SNAPSHOT_PUBLIC_URLS;
else process.env.SNAPSHOT_PUBLIC_URLS = PREV_SNAP;
