/** The origin guard: loopback on any port, exact origins, schemes refused for navigation. */

import { describe, expect, it } from "vitest";
import { OriginGuard, isLoopbackHost } from "../src/browser/origins.js";

describe("OriginGuard", () => {
  const guard = new OriginGuard(["loopback", "https://sso.test.example", "http://app.test.example:8080"]);

  it("reads loopback as every local name and address, on any port", () => {
    for (const url of [
      "http://localhost:4200/",
      "http://127.0.0.1:8081/api",
      "http://[::1]:4202/remoteEntry.js",
      "http://app.localhost:1/",
      "ws://localhost:4200/ng-cli-ws",
      "https://127.0.0.2/",
    ]) {
      expect(guard.isAllowed(url), url).toBe(true);
    }
    expect(isLoopbackHost("LOCALHOST")).toBe(true);
    expect(isLoopbackHost("localhost.evil.test")).toBe(false);
  });

  it("allows exact origins only: scheme, host and port", () => {
    expect(guard.isAllowed("https://sso.test.example/realms/x?y=1")).toBe(true);
    expect(guard.isAllowed("wss://sso.test.example/socket")).toBe(true);
    expect(guard.isAllowed("http://sso.test.example/")).toBe(false);
    expect(guard.isAllowed("https://sso.test.example:8443/")).toBe(false);
    expect(guard.isAllowed("http://app.test.example:8080/x")).toBe(true);
    expect(guard.isAllowed("http://app.test.example/x")).toBe(false);
    expect(guard.isAllowed("http://esterno.invalid/")).toBe(false);
    expect(guard.isAllowed("http://93.184.216.34/")).toBe(false);
  });

  it("lets local sub-resources through and refuses other schemes", () => {
    expect(guard.isAllowed("data:image/png;base64,AAAA")).toBe(true);
    expect(guard.isAllowed("blob:http://localhost:4200/1")).toBe(true);
    expect(guard.isAllowed("file:///etc/passwd")).toBe(false);
    expect(guard.isAllowed("chrome://settings")).toBe(false);
    expect(guard.isAllowed("not a url")).toBe(false);
  });

  it("refuses navigation outside http(s), with credentials, or to other origins", () => {
    expect(guard.navigationRefusal("http://localhost:4200/pratiche")).toBeUndefined();
    for (const url of ["file:///etc/hosts", "data:text/html,x", "javascript:alert(1)", "chrome://version"]) {
      expect(guard.navigationRefusal(url), url).toMatch(/only http\(s\)/);
    }
    expect(guard.navigationRefusal("http://u:p@localhost/")).toMatch(/credentials/);
    expect(guard.navigationRefusal("https://www.example.com/")).toMatch(/not an allowed origin.*browser\.allowedOrigins/);
    expect(guard.navigationRefusal("relative/path")).toMatch(/not an absolute URL/);
  });

  it("maps every name to nothing except localhost and the allowed hosts", () => {
    expect(guard.resolverRules()).toBe(
      "MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1], EXCLUDE sso.test.example, EXCLUDE app.test.example",
    );
    expect(new OriginGuard(["https://10.0.0.5"]).resolverRules()).toBe("MAP * ~NOTFOUND, EXCLUDE 10.0.0.5");
    expect(new OriginGuard(["loopback"]).describe()).toBe("localhost/127.0.0.1/[::1] on any port");
    expect(guard.httpsOrigins()).toEqual(["https://sso.test.example"]);
  });
});
