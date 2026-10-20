import { expect, test } from "bun:test";
import { normalizeDomain } from "./index";

test("domains lower-case before the www. prefix is removed", () => {
	for (const value of ["WWW.Example.com", " www.example.com ", "Example.COM"])
		expect(normalizeDomain(value)).toBe("example.com");
	expect(normalizeDomain("wwwexample.com")).toBe("wwwexample.com");
});
