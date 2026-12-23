import { expect, test } from "bun:test";
import { filesFromDrop } from "./drop";

const file = (path: string, readable = true) => ({
  isFile: true,
  isDirectory: false,
  name: path.split("/").pop() as string,
  fullPath: `/${path}`,
  file: (ok: (f: File) => void, err: (e: unknown) => void) =>
    readable ? ok(new File(["x"], path)) : err(new DOMException("gone", "NotFoundError")),
});
const folder = (path: string, children: unknown[]) => ({
  isFile: false,
  isDirectory: true,
  name: path,
  fullPath: `/${path}`,
  createReader: () => {
    const batches = [children, []];
    return { readEntries: (ok: (e: unknown[]) => void) => ok(batches.shift() ?? []) };
  },
});
const drop = (...entries: unknown[]) =>
  ({
    items: entries.map((e) => ({ kind: "file", webkitGetAsEntry: () => e })),
    files: [],
  }) as unknown as DataTransfer;

test("a dropped folder keeps its paths", async () => {
  const got = await filesFromDrop(drop(folder("trip", [file("trip/1.jpg")]), file("a.txt")));
  expect(got.map((f) => f.path)).toEqual(["trip/1.jpg", "a.txt"]);
});

test("a file the browser cannot read does not lose the others, and is named", async () => {
  const unread: string[] = [];
  const got = await filesFromDrop(
    drop(folder("trip", [file("trip/1.jpg"), file("trip/gone.jpg", false), file("trip/3.jpg")])),
    unread,
  );
  expect(got.map((f) => f.path)).toEqual(["trip/1.jpg", "trip/3.jpg"]);
  expect(unread).toEqual(["trip/gone.jpg"]);
});
