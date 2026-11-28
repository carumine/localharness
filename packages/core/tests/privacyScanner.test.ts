/**
 * The scanner of text that leaves the machine: one positive case per motive,
 * a set of negatives (public technical prose that must pass untouched), and
 * the round trip of the placeholders.
 */

import { describe, expect, it } from "vitest";
import {
  protectOutgoing,
  restorePlaceholders,
  scanForLeaks,
  type PrivacyCategory,
  type PrivacyVocabulary,
} from "../src/index.js";

const vocabulary: PrivacyVocabulary = {
  identifiers: ["ZephyrQuillLedger", "OrderSagaService", "UserService", "index", "zephyr-gateway", "Mirtillo"],
  terms: ["Acmecorp", "Project Nebula"],
  allowed: ["Temporal"],
};

const categories = (text: string) => scanForLeaks(text, vocabulary).map((finding) => finding.category);

describe("scanner: positives, one per motive", () => {
  const positives: Array<[string, PrivacyCategory]> = [
    ["the key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123", "secret"],
    ["password = hunter2-very-secret", "secret"],
    ["Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345", "secret"],
    ["-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----", "secret"],
    ["use ghp_abcdefghijklmnopqrstuvwxyz0123456789 for CI", "secret"],
    ["AKIAABCDEFGHIJKLMNOP is the access key", "secret"],
    ["postgres://admin:s3cret@db/x", "secret"],
    ["```java\nclass Foo {}\n```", "code"],
    ["import org.example.billing.Ledger;", "code"],
    ["public class LedgerService extends Base {", "code"],
    ["the call repository.findAll() is slow", "code"],
    ["it does SELECT id FROM orders WHERE x", "code"],
    ["value is `a = b;` there", "code"],
    ["@Value(\"x\") is injected", "code"],
    ["the url is $" + "{base.url}/x", "code"],
    ["<groupId>x</groupId> in the build", "code"],
    ["const f = (a) => a + 1", "code"],
    ["see WmVwaHlyUXVpbGxMZWRnZXI= in the log", "encoded"],
    ["hash 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "encoded"],
    ["the ZephyrQuillLedger is slow", "identifier"],
    ["the zephyr_quill_ledger table", "identifier"],
    ["the Zephyr Quill Ledger service", "identifier"],
    ["the zephyr-gateway module", "identifier"],
    ["Mirtillo fails at night", "identifier"],
    ["acmecorp wants it", "term"],
    ["ACMECORP wants it", "term"],
    ["the A-c-m-e-c-o-r-p team", "term"],
    ["for project nebula", "term"],
    ["host db01.acme.internal answers", "host"],
    ["the box ci.example-client.it is down", "host"],
    ["at 10.1.2.3 there", "ip"],
    ["at fe80::1ff:fe23:4567:890a there", "ip"],
    ["see https://wiki.client.corp/page", "url"],
    ["file /opt/app/conf/application.yml", "path"],
    ["file ~/work/client/notes.md", "path"],
    ["file C:\\Users\\mario\\app.ini", "path"],
    ["module src/main/resources/application.yml", "path"],
    ["write to mario.rossi@client.it", "email"],
    ["codice RSSMRA80A01H501U", "personal-id"],
    ["iban IT60X0542811101000000123456", "personal-id"],
  ];
  for (const [text, category] of positives) {
    it(`${category}: ${JSON.stringify(text.slice(0, 40))}`, () => {
      expect(categories(text)).toContain(category);
    });
  }
});

describe("scanner: negatives, public technical prose", () => {
  const negatives = [
    "We use Kafka with the transactional outbox pattern on Spring Boot 3.2, Java 21 and Postgres 16.",
    "Should the saga orchestrator or each service own the compensation step when a payment fails?",
    "Angular 19 with module federation and PrimeNG; the remote loads twice on navigation.",
    "Keycloak 26 issues tokens with a 5 minute lifetime; refresh fails after the session idle timeout.",
    "The user service and the order service share a database today; we want to split it.",
    "Node.js 22, ASP.NET Core 8, Socket.IO and TCP/IP; reads and writes go through I/O threads.",
    "Version 1.2.3 of the client library, retries 3 times with exponential backoff (base 200 ms).",
    "Workflow processes with BPMN timers and Helm charts on Kubernetes 1.31.",
    "Documentation: https://kafka.apache.org/documentation and https://spring.io/guides.",
    "Is at-least-once delivery acceptable if the consumer is idempotent by a business key?",
    "The nightly run starts at 02:30:00 and the billing gateway times out after 30 s.",
    "The batch job reads 2 million rows per night and the window is 4 hours.",
    "We considered CQRS with a read model in Elasticsearch, and rejected it for the team size.",
    "An internal host behind the VPN serves the artifacts; builds fail when it is slow.",
    "Use a placeholder such as <IDENT_1> when you refer to the component.",
  ];
  for (const text of negatives) {
    it(JSON.stringify(text.slice(0, 50)), () => {
      expect(scanForLeaks(text, vocabulary)).toEqual([]);
    });
  }

  it("does not report a public name the profile allows", () => {
    expect(scanForLeaks("Temporal", { terms: ["Temporal"], allowed: ["Temporal"] })).toEqual([]);
  });

  it("does not report generic identifiers of the workspace", () => {
    expect(scanForLeaks("the UserService and the index", vocabulary)).toEqual([]);
  });

  it("does not report a private single word inside another word", () => {
    expect(scanForLeaks("mirtillopolis", vocabulary)).toEqual([]);
  });
});

describe("scanner: parts of compounds, inflections, accents (review follow-up, B3)", () => {
  const review: PrivacyVocabulary = { identifiers: ["NostroReconciliationService", "ServiNet"], terms: ["AcmeBank", "Zephyr"] };
  const found = (text: string) => scanForLeaks(text, review).map((finding) => finding.category);
  for (const text of [
    "Our Nostro module fails at month end.",
    "the reconciliation service for nostro accounts",
    "All NostroReconciliationServices share one pool.",
    "Zephyrs are deployed twice.",
    "the acmebanking flow times out",
    "Acmé Bank wants a report.",
    "Zéphyr owns the batch.",
    "settleNostroPositions is slow",
  ]) {
    it(`reports ${JSON.stringify(text)}`, () => {
      expect(found(text).length).toBeGreaterThan(0);
    });
  }

  it("does not take any short tail for an inflection", () => {
    expect(scanForLeaks("The servizio layer is accessible.", review)).toEqual([]);
  });

  it("does not report the common words of a compound on their own", () => {
    expect(scanForLeaks("the reconciliation service retries", review)).toEqual([]);
  });
});

describe("protectOutgoing", () => {
  it("masks names with placeholders and restores them in the answer", () => {
    const text = "The ZephyrQuillLedger of acmecorp calls db01.acme.internal; acmecorp needs an answer. See /opt/app/x.yml";
    const result = protectOutgoing(text, vocabulary, "mask");
    expect(result.status).toBe("masked");
    expect(result.text).toBe("The <IDENT_1> of <NAME_1> calls <HOST_1>; <NAME_1> needs an answer. See <PATH_1>");
    for (const leaked of ["Zephyr", "acmecorp", "db01", "/opt"]) expect(result.text).not.toContain(leaked);
    const answer = "Split <IDENT_1> per tenant; ask <NAME_1> about <HOST_1>, keep <PATH_1>. <UNKNOWN_1> stays.";
    expect(restorePlaceholders(answer, result.table)).toBe(
      "Split ZephyrQuillLedger per tenant; ask acmecorp about db01.acme.internal, keep /opt/app/x.yml. <UNKNOWN_1> stays.",
    );
  });

  it("round-trips every placeholder without loss", () => {
    const text = "acmecorp, Project Nebula, Mirtillo, 10.0.0.7, mario.rossi@client.it, https://wiki.client.corp/x";
    const result = protectOutgoing(text, vocabulary, "mask");
    expect(result.status).toBe("masked");
    expect(restorePlaceholders(result.text, result.table)).toBe(text);
  });

  it("blocks instead of masking when the profile says block", () => {
    const result = protectOutgoing("acmecorp wants it", vocabulary, "block");
    expect(result.status).toBe("blocked");
    expect(result.text).toBe("");
    expect(result.blocking.map((finding) => finding.category)).toEqual(["term"]);
  });

  it("always blocks secrets, code and encoded blobs, even in mask mode", () => {
    for (const text of ["token: sk-ant-abcdefghijklmnopqrstuvwxyz", "```\nx = 1;\n```", "WmVwaHlyUXVpbGxMZWRnZXI="]) {
      expect(protectOutgoing(text, vocabulary, "mask").status).toBe("blocked");
    }
  });

  it("passes clean text unchanged", () => {
    const text = "Which isolation level avoids lost updates with optimistic locking in Postgres 16?";
    expect(protectOutgoing(text, vocabulary, "mask")).toMatchObject({ status: "clean", text, table: [] });
  });
});
