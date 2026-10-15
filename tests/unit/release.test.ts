import { expect, test } from "bun:test";
import { releaseInfo } from "../../scripts/release";
const changelog =
  "# Changelog\n\n## [0.2.0] - 2026-10-16\n\nAdd verified collection and packaging improvements for the next release.\n\n## [0.1.0] - 2026-10-15\n\nFirst private release with Docker and tracker packages.\n";
test("release validation selects exactly the matching changelog and rejects mismatched versions", () => {
  expect(releaseInfo("v0.1.0", "0.1.0", "0.1.0", changelog)).toMatchObject({
    version: "0.1.0",
    channel: "latest",
    prerelease: false,
  });
  expect(
    releaseInfo("v0.2.0", "0.2.0", "0.2.0", changelog).notes,
  ).not.toContain("[0.1.0]");
  expect(() => releaseInfo("v0.2.0", "0.1.0", "0.1.0", changelog)).toThrow();
  expect(() => releaseInfo("v0.1.0", "0.1.0", "0.2.0", changelog)).toThrow();
  expect(() => releaseInfo("v0.3.0", "0.3.0", "0.3.0", changelog)).toThrow();
  expect(() =>
    releaseInfo("v0.1.0\ninjected=1", "0.1.0", "0.1.0", changelog),
  ).toThrow();
});
test("prereleases use next without publishing to the stable channel", () => {
  expect(
    releaseInfo(
      "v0.2.0-rc.1",
      "0.2.0-rc.1",
      "0.2.0-rc.1",
      changelog.replace("[0.2.0]", "[0.2.0-rc.1]"),
    ),
  ).toMatchObject({ prerelease: true, channel: "next" });
});
