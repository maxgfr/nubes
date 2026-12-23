import { expect, signIn, test, useExisting } from "./fixtures";

test("sign in, pick a repository, upload, browse, preview", async ({ page, gh }) => {
  await signIn(page);
  await expect(page.getByText("Nothing here yet")).toBeVisible();

  await page.locator("input[type=file]:not([webkitdirectory]):not([capture])").setInputFiles([
    { name: "hello.txt", mimeType: "text/plain", buffer: Buffer.from("hello from the iPad\n") },
    { name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("# notes\n") },
  ]);
  await expect(page.getByText("All uploads saved")).toBeVisible();
  expect(gh.files("octo/files")).toMatchObject({
    "hello.txt": "hello from the iPad\n",
    "notes.md": "# notes\n",
  });
  // One commit for the metadata, one for both files.
  expect(gh.commitCount("octo/files")).toBe(2);

  await page.getByRole("button", { name: /^hello\.txt/ }).click();
  await expect(page.locator(".preview pre")).toHaveText("hello from the iPad\n");
  await page.keyboard.press("Escape");

  // Re-uploading the same content commits nothing.
  await page
    .locator("input[type=file]:not([webkitdirectory]):not([capture])")
    .setInputFiles([
      { name: "hello.txt", mimeType: "text/plain", buffer: Buffer.from("hello from the iPad\n") },
    ]);
  await expect(page.locator(".up-unchanged")).toBeVisible();
  expect(gh.commitCount("octo/files")).toBe(2);
});

test("changes from another device show up on their own", async ({ page, gh }) => {
  await page.clock.install();
  await signIn(page);
  gh.push("octo/files", { "from-mac/report.pdf": "%PDF-1.7" }, "nubes: 1 added (from mac)");
  await page.clock.runFor(31_000);
  await expect(page.getByRole("button", { name: /^from-mac/ })).toBeVisible();
  await page.getByRole("button", { name: /^from-mac/ }).click();
  await expect(page.getByRole("button", { name: /^report\.pdf/ })).toBeVisible();
});

test("folders, rename, delete, history and restore", async ({ page, gh }) => {
  gh.push("octo/files", { "docs/a.txt": "v1", "docs/b.txt": "B" }, "first");
  gh.push("octo/files", { "docs/a.txt": "v2" }, "second");
  await signIn(page);
  await page.getByRole("button", { name: /^docs/ }).click();
  await expect(page.getByRole("button", { name: /^a\.txt/ })).toBeVisible();

  // History of a.txt: restore v1.
  await page.getByRole("button", { name: "Actions for a.txt" }).click();
  await page.getByRole("menuitem", { name: "History" }).click();
  await expect(page.getByText("second")).toBeVisible();
  await page.getByRole("button", { name: "Restore" }).first().click();
  await expect.poll(() => gh.files("octo/files")["docs/a.txt"]).toBe("v1");

  // Rename b.txt into a sub-folder.
  await page.getByRole("button", { name: "Actions for b.txt" }).click();
  await page.getByRole("menuitem", { name: "Rename or move" }).click();
  await page.getByLabel(/New path/).fill("docs/old/b.txt");
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await expect
    .poll(() => Object.keys(gh.files("octo/files")).sort())
    .toEqual([".nubes/meta.json", "docs/a.txt", "docs/old/b.txt"]);

  // Delete the sub-folder.
  await page.getByRole("button", { name: "Actions for old" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect.poll(() => gh.files("octo/files")["docs/old/b.txt"]).toBeUndefined();
});

test("a new folder receives uploads; oversize and ignored files are refused", async ({
  page,
  gh,
}) => {
  await signIn(page);
  await page.getByRole("button", { name: /New folder/ }).click();
  await page.getByLabel("Name").fill("Scans 2026");
  await page.getByRole("button", { name: "Create" }).click();
  await page.locator("input[type=file]:not([webkitdirectory]):not([capture])").setInputFiles([
    { name: "page1.jpg", mimeType: "image/jpeg", buffer: Buffer.from("jpg") },
    { name: ".DS_Store", mimeType: "application/octet-stream", buffer: Buffer.from("junk") },
  ]);
  await expect(page.getByText("Skipped: ignored")).toBeVisible();
  await expect.poll(() => gh.files("octo/files")["Scans 2026/page1.jpg"]).toBe("jpg");
  expect(gh.files("octo/files")["Scans 2026/.DS_Store"]).toBeUndefined();
});

test("the page refuses to talk to anything but GitHub (CSP)", async ({ page }) => {
  await page.goto("/?nosw");
  const csp = await page
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .getAttribute("content");
  expect(csp).toContain("connect-src 'self' https://api.github.com");
  expect(csp).not.toContain("unsafe-inline");
});

test("the page that brings data from the old address is not the service worker's", async ({
  page,
}) => {
  await page.goto("/");
  // The worker is installed and answers for this site.
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.goto("/move.html");
  await expect(page.getByRole("heading", { name: "Bring your data here" })).toBeVisible();
  const kept = await page.evaluate(async () => {
    const paths: string[] = [];
    for (const name of await caches.keys())
      for (const r of await (await caches.open(name)).keys()) paths.push(new URL(r.url).pathname);
    return paths;
  });
  expect(kept).toContain("/index.html");
  expect(kept).not.toContain("/move.html");
  // Nor are the pages that explain nubes.
  await page.goto("/about/");
  await expect(page).toHaveTitle("How nubes keeps your files in GitHub repositories");
  expect(kept.filter((path) => path.startsWith("/about"))).toEqual([]);
});

test("the repository list can be searched, and the token changed", async ({ page, gh }) => {
  gh.addRepo("octo/photos");
  gh.addRepo("octo/notes-archive");
  await page.goto("/?nosw");
  await page.getByLabel("GitHub token").fill("test-token");
  await page.getByRole("button", { name: "Continue" }).click();
  await useExisting(page);
  const search = page.getByRole("searchbox", { name: "Search repositories" });
  await search.fill("NOTES");
  await expect(page.locator(".repo-item")).toHaveCount(1);
  await expect(page.locator(".repo-item")).toContainText("octo/notes-archive");
  await search.fill("nothing-like-this");
  await expect(page.getByText(/No repository matches/)).toBeVisible();
  // Enter picks the only match.
  await search.fill("photo");
  await search.press("Enter");
  await expect(page.getByText("Nothing here yet")).toBeVisible();

  // Back to the picker, then a new token.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Use another repository" }).click();
  await page.getByRole("button", { name: "Use another token" }).click();
  await expect(page.getByLabel("GitHub token")).toBeVisible();
  await expect(page.getByLabel("GitHub token")).toHaveValue("");
});

test("a bad token is refused with a clear message", async ({ page, gh }) => {
  void gh;
  await page.goto("/?nosw");
  await page.getByLabel("GitHub token").fill("wrong");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("alert")).toContainText("refused the token");
});

test("a read-only token is stopped at the picker, not at the first upload", async ({
  page,
  gh,
}) => {
  gh.tokens.add("read-only");
  gh.readOnly.add("read-only");
  gh.push("octo/files", { "a.txt": "A" });
  await page.goto("/?nosw");
  // The token steps are spelled out (GitHub ignores pre-filling parameters).
  await expect(page.getByText("Only select repositories")).toBeVisible();
  await page.getByLabel("GitHub token").fill("read-only");
  await page.getByRole("button", { name: "Continue" }).click();
  await useExisting(page);
  await page.getByRole("button", { name: /octo\/files/ }).click();
  await expect(page.getByRole("alert")).toContainText("but not write to it");
  await expect(page.getByText(/files? ·/)).toHaveCount(0);
});

test("a token that sees only public repositories is told how to fix it", async ({ page, gh }) => {
  gh.addRepo("octo/site", { private: false });
  await page.goto("/?nosw");
  await page.getByLabel("GitHub token").fill("test-token");
  await page.getByRole("button", { name: "Continue" }).click();
  await useExisting(page);
  await expect(page.getByRole("button", { name: /octo\/site/ })).toBeVisible();
  // octo/files is private: no warning.
  await expect(page.locator(".notice")).toHaveCount(0);

  await page.route("https://api.github.com/user/repos**", (route) =>
    route.fulfill({
      json: [
        {
          full_name: "octo/site",
          default_branch: "main",
          private: false,
          permissions: { push: true },
        },
      ],
    }),
  );
  await page.reload();
  await useExisting(page);
  await expect(page.getByText("This token only sees public repositories.")).toBeVisible();
  await expect(page.locator(".notice")).toContainText("Read and write");
});
