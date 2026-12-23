import type { Page } from "@playwright/test";
import { expect, test, useExisting } from "./fixtures";

const PASS = "correct horse battery staple";
const upload = "input[type=file]:not([webkitdirectory]):not([capture])";

test("an encrypted folder: GitHub stores ciphertext; another session needs the passphrase", async ({
  page,
  gh,
}) => {
  test.setTimeout(90_000);
  await page.goto("/?nosw");
  await page.getByLabel("GitHub token").fill("test-token");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel(/Encrypt the files end to end/).check();
  await page.getByLabel(/^Passphrase/).fill(PASS);
  await page.getByLabel("The passphrase again").fill("not the same one");
  await useExisting(page);
  await page.getByRole("button", { name: /octo\/files/ }).click();
  await expect(page.getByRole("alert")).toContainText("differ");
  await page.getByLabel("The passphrase again").fill(PASS);
  await page.getByRole("button", { name: /octo\/files/ }).click();
  await expect(page.getByText("Nothing here yet")).toBeVisible({ timeout: 30_000 });

  await page
    .locator(upload)
    .setInputFiles([
      { name: "diary.txt", mimeType: "text/plain", buffer: Buffer.from("dear diary") },
    ]);
  await expect(page.getByText("All uploads saved")).toBeVisible();
  const stored = gh.files("octo/files");
  expect(stored["diary.txt.pqbox"]).toBeDefined();
  expect(stored["diary.txt.pqbox"]).not.toContain("dear diary");
  expect(stored["diary.txt"]).toBeUndefined();
  await page.locator(".row-main", { hasText: "diary.txt" }).click();
  await expect(page.locator(".preview pre")).toHaveText("dear diary");
  await page.keyboard.press("Escape");

  // A new session: the names are listed, the contents wait for the passphrase.
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByText("Encrypted end to end.")).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByLabel("GitHub token").fill("test-token");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("This folder is encrypted end to end.")).toBeVisible();
  await expect(page.locator(".row-main", { hasText: "diary.txt" })).toBeVisible();
  await page.getByLabel("Passphrase", { exact: true }).fill("wrong");
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByRole("alert")).toContainText("Wrong passphrase", { timeout: 30_000 });
  await page.getByLabel("Passphrase", { exact: true }).fill(PASS);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByText("This folder is encrypted end to end.")).toHaveCount(0, {
    timeout: 30_000,
  });
  await page.locator(".row-main", { hasText: "diary.txt" }).click();
  await expect(page.locator(".preview pre")).toHaveText("dear diary");
});

/** Whether `text` is readable in what the page stores in IndexedDB; with `path`, first stores it as its unsaved text. */
const storedInClear = (page: Page, text: string, path?: string) =>
  page.evaluate(
    ([wanted, unsavedIn]) =>
      new Promise<boolean>((resolve, reject) => {
        const req = indexedDB.open("nubes");
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const t = req.result.transaction("kv", "readwrite");
          const kv = t.objectStore("kv");
          const keys = kv.getAllKeys();
          let found = false;
          keys.onsuccess = () => {
            const tree = keys.result.map(String).find((k) => k.startsWith("tree:"));
            if (unsavedIn && tree)
              kv.put(
                [{ path: unsavedIn, baseSha: null, text: wanted, at: Date.now() }],
                tree.replace("tree:", "drafts:"),
              );
            const all = kv.getAll();
            all.onsuccess = () => {
              found = JSON.stringify(all.result).includes(wanted as string);
            };
          };
          t.oncomplete = () => {
            req.result.close();
            resolve(found);
          };
          t.onabort = () => reject(t.error);
        };
      }),
    [text, path] as const,
  );

test("unsaved text of an encrypted folder is erased or kept on leaving, as the person says", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto("/?nosw");
  await page.getByLabel("GitHub token").fill("test-token");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel(/Encrypt the files end to end/).check();
  await page.getByLabel(/^Passphrase/).fill(PASS);
  await page.getByLabel("The passphrase again").fill(PASS);
  await useExisting(page);
  await page.getByRole("button", { name: /octo\/files/ }).click();
  await expect(page.getByText("Nothing here yet")).toBeVisible({ timeout: 30_000 });
  // As the editor keeps it, in another tab for instance.
  await expect.poll(() => storedInClear(page, "a secret thought", "diary.txt")).toBe(true);

  // Forgetting the key: nothing happens before the person chose; here, to keep the text.
  const question = page.getByRole("alertdialog", { name: "Text left on this device" });
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Forget the key here" }).click();
  await expect(question).toContainText("diary.txt");
  await expect(question).toContainText("not encrypted");
  await expect(page.getByText("This folder is encrypted end to end.")).toHaveCount(0);
  await question.getByRole("button", { name: "Keep it on this device" }).click();
  await expect(page.getByText("This folder is encrypted end to end.")).toBeVisible();
  expect(await storedInClear(page, "a secret thought")).toBe(true);

  // Signing out: asked again; erased this time, it is gone from the device and not offered again.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await question.getByRole("button", { name: "Erase the text" }).click();
  await expect(page.getByLabel("GitHub token")).toBeVisible();
  expect(await storedInClear(page, "a secret thought")).toBe(false);
});
