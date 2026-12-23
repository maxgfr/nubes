/** What a person typed, chose or sent is not lost, and what did not happen is said. */
import type { Page, Route } from "@playwright/test";
import { expect, signIn, test, useExisting } from "./fixtures";

const upload = "input[type=file]:not([webkitdirectory]):not([capture])";
const file = (name: string, text: string) => ({
  name,
  mimeType: "text/plain",
  buffer: Buffer.from(text),
});

/** Makes the requests matching `method` and `url` wait until the returned function is called. */
async function hold(page: Page, method: string, url: string): Promise<() => void> {
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await page.route(url, async (route: Route) => {
    if (route.request().method() === method) await gate;
    await route.fallback();
  });
  return release;
}

/** What the browser would ask when the page is closed: false when it would just close. */
const asksBeforeLeaving = (page: Page) =>
  page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));

test("text typed in a note survives a reload, then an expired token", async ({
  page,
  gh,
  browserName,
}) => {
  gh.push("octo/files", { "list.md": "one\n" });
  await signIn(page);
  await page.locator(".row-main", { hasText: "list.md" }).click();
  await page.getByRole("button", { name: "Edit" }).click();
  const editor = page.getByLabel("Content of list.md");
  await editor.fill("one\ntwo\n");
  if (browserName !== "webkit") {
    // (Playwright's WebKit sessions are ephemeral: what they store may not outlive a reload.)
    await expect.poll(() => asksBeforeLeaving(page)).toBe(false);
    await page.reload();
    await page
      .getByRole("region", { name: "Text not saved" })
      .getByRole("button", { name: "Continue" })
      .click();
    await expect(editor).toHaveValue("one\ntwo\n");
  }
  await editor.fill("one\ntwo\nthree\n");

  // The token expires: saving fails, the page asks for another one and says why.
  gh.tokens.delete("test-token");
  gh.tokens.add("new-token");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("expired or revoked");
  await page.getByLabel("GitHub token").fill("new-token");
  await page.getByRole("button", { name: "Continue" }).click();
  await page
    .getByRole("region", { name: "Text not saved" })
    .getByRole("button", { name: "Continue" })
    .click();
  await expect(editor).toHaveValue("one\ntwo\nthree\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => gh.files("octo/files")["list.md"]).toBe("one\ntwo\nthree\n");
  await expect(page.getByRole("region", { name: "Text not saved" })).toHaveCount(0);
});

test("closing the page while files are sent asks first; leaving the folder too", async ({
  page,
  gh,
}) => {
  await signIn(page);
  const release = await hold(page, "POST", "https://api.github.com/repos/*/*/git/blobs");
  await page.locator(upload).setInputFiles([file("a.txt", "A")]);
  await expect(page.locator(".up")).toHaveCount(1);
  expect(await asksBeforeLeaving(page)).toBe(true);

  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Sign out" }).click();
  await expect(settings.getByRole("alert")).toContainText("still being uploaded");
  await page.keyboard.press("Escape");

  release();
  await expect.poll(() => gh.files("octo/files")["a.txt"]).toBe("A");
  await expect(page.getByText("All uploads saved")).toBeVisible();
  expect(await asksBeforeLeaving(page)).toBe(false);
});

test("in a big drop, what failed is on top and can be sent again", async ({ page, gh }) => {
  gh.push("octo/files", { "docs/a.txt": "A" });
  await signIn(page);
  const many = Array.from({ length: 230 }, (_, i) => file(`n${i}.txt`, String(i)));
  await page.locator(upload).setInputFiles([file("docs", "a file, not a folder"), ...many]);
  await expect(page.getByText("1 upload failed")).toBeVisible({ timeout: 40_000 });
  await expect(page.locator(".uploads li").first()).toContainText("a folder has this name");
  const files = gh.files("octo/files");
  expect(files["n229.txt"]).toBe("229");
  expect(files["docs/a.txt"]).toBe("A");
  await expect(page.locator(".uploads").getByRole("button", { name: "Try again" })).toBeVisible();
});

/** Drops "dropped.txt" on the page, whose reading only ends when the returned function is called. */
async function slowDrop(page: Page): Promise<() => Promise<void>> {
  await page.evaluate(() => {
    const w = window as unknown as { release: () => void };
    const entry = {
      isFile: true,
      isDirectory: false,
      name: "dropped.txt",
      fullPath: "/dropped.txt",
      file: (ok: (f: File) => void) => {
        w.release = () => ok(new File(["here"], "dropped.txt"));
      },
    };
    const e = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", {
      value: {
        types: ["Files"],
        files: [],
        items: [{ kind: "file", webkitGetAsEntry: () => entry }],
      },
    });
    document.querySelector(".explorer")?.dispatchEvent(e);
  });
  return () => page.evaluate(() => (window as unknown as { release: () => void }).release());
}

test("a drop goes to the folder it was dropped in, even when reading it takes a while", async ({
  page,
  gh,
}) => {
  gh.push("octo/files", { "docs/a.txt": "A" });
  await signIn(page);
  const release = await slowDrop(page);
  await page.locator(".row-main", { hasText: "docs" }).click();
  await expect(page.locator(".row-main", { hasText: "a.txt" })).toBeVisible();
  await release();
  await expect.poll(() => gh.files("octo/files")["dropped.txt"]).toBe("here");
  expect(gh.files("octo/files")["docs/dropped.txt"]).toBeUndefined();
});

test("a drop never reaches another repository opened while it is read", async ({ page, gh }) => {
  gh.addRepo("octo/other");
  await signIn(page);
  const release = await slowDrop(page);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Use another repository" }).click();
  await useExisting(page);
  await page.getByRole("button", { name: /octo\/other/ }).click();
  await expect(page.getByText("Nothing here yet")).toBeVisible();
  await release();
  await expect(page.getByText("the files were not added")).toBeVisible();
  expect(gh.commitCount("octo/other")).toBe(0);
  expect(gh.files("octo/files")["dropped.txt"]).toBeUndefined();
});

test("a refused new name is told in the dialog, with what was typed still there", async ({
  page,
  gh,
}) => {
  gh.push("octo/files", { "a.txt": "A", "b.txt": "B" });
  await signIn(page);
  await page.getByRole("button", { name: "Actions for a.txt" }).click();
  await page.getByRole("menuitem", { name: "Rename or move" }).click();
  await page.getByLabel(/New path/).fill("b.txt");
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("b.txt already exists");
  await expect(page.getByLabel(/New path/)).toHaveValue("b.txt");
  await page.keyboard.press("Escape");

  // Cancelling a move keeps the selection.
  await page.getByRole("button", { name: "Select" }).click();
  await page.locator(".row-main", { hasText: "a.txt" }).click();
  await page.getByRole("button", { name: "Move…" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("1 selected")).toBeVisible();
});

test("a text changed elsewhere while it is open is not edited from its old version", async ({
  page,
  gh,
}) => {
  gh.push("octo/files", { "list.md": "one\n" });
  await signIn(page);
  await page.locator(".row-main", { hasText: "list.md" }).click();
  await expect(page.locator(".preview pre")).toHaveText("one\n");
  const release = await hold(page, "GET", "https://api.github.com/repos/*/*/git/blobs/*");
  gh.push("octo/files", { "list.md": "one, and more from the mac\n" });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("dialog").getByText("27 B")).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit" })).toHaveCount(0);
  release();
  await expect(page.locator(".preview pre")).toHaveText("one, and more from the mac\n");
  await expect(page.getByRole("button", { name: "Edit" })).toBeVisible();
});

test("the actions of a file work from the keyboard", async ({ page, gh }) => {
  gh.push("octo/files", { "a.txt": "A" });
  await signIn(page);
  const more = page.getByRole("button", { name: "Actions for a.txt" });
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Download" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "History" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(more).toBeFocused();
});

test("a folder of many files is drawn part by part", async ({ page, gh }) => {
  gh.push(
    "octo/files",
    Object.fromEntries(Array.from({ length: 620 }, (_, i) => [`f${i}.txt`, "x"])),
  );
  await signIn(page);
  await expect(page.locator(".file-row")).toHaveCount(500);
  await expect(page.getByText("620 files in total")).toBeVisible();
  await page.getByRole("button", { name: "Show more (120 left)" }).click();
  await expect(page.locator(".file-row")).toHaveCount(620);
});

test("on a phone nothing is wider than the screen, and dialogs can be closed", async ({
  page,
  gh,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const long = "a-very-long-folder-name-without-any-space-to-break-the-line-at";
  gh.push("octo/files", { [`${long}/notes.md`]: "n" });
  await signIn(page);
  const widest = () =>
    page.evaluate(() =>
      Math.max(
        ...[...document.querySelectorAll(".topbar *, .content *, dialog[open] *")]
          .filter((e) => !e.closest(".hide-sm, .visually-hidden") && !e.closest("svg"))
          .map((e) => e.getBoundingClientRect().right),
      ),
    );
  // Buttons that only show an icon there still have their name.
  await expect(page.getByRole("button", { name: "New folder" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Select" })).toBeVisible();
  expect(await widest()).toBeLessThanOrEqual(360);

  await page.locator(".row-main", { hasText: long }).click();
  await expect(page.locator(".row-main", { hasText: "notes.md" })).toBeVisible();
  expect(await widest()).toBeLessThanOrEqual(360);

  await page.locator(".row-main", { hasText: "notes.md" }).click();
  await expect(page.getByRole("button", { name: "Edit" })).toBeVisible();
  expect(await widest()).toBeLessThanOrEqual(360);
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
