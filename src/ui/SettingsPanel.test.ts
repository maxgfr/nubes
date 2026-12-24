import { expect, test } from "bun:test";
import { poolLink } from "../store/settings";
import { initCommand } from "./SettingsPanel";

test("the command for another device links the folder that is open, not the whole repository", () => {
  const repo = { repo: "octo/files", branch: "main", prefix: "" };
  expect(initCommand(repo)).toBe("nubes init octo/files");
  expect(initCommand({ ...repo, prefix: "cloud/vault" })).toBe("nubes init octo/files:cloud/vault");
  expect(initCommand({ ...repo, prefix: "l'été $1" })).toBe("nubes init 'octo/files:l'\\''été $1'");
  expect(initCommand(poolLink("octo", "photos", 1024))).toBe("nubes init photos");
  expect(initCommand(null)).toBe("nubes init owner/repo");
});
