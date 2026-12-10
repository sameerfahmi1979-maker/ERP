import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEidPhysicalOriginal } from "@/server/dms-eid-physical-original";

const mock = vi.hoisted(() => ({ execFile: vi.fn(), received: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("node:child_process", () => ({ execFile: mock.execFile }));
vi.mock("node:os", () => ({ platform: () => "linux" }));

// The subprocess boundary is mocked. No original, identity, OCR export or
// authority record from an operational environment is used by these tests.
const bytes = Buffer.from("%PDF-1.7\nsynthetic process-boundary fixture\n%%EOF\n");
const sourceHash = createHash("sha256").update(bytes).digest("hex");
const fields = {
  issuer_country: "AE", emirates_id_number: "784-2000-0000000-0", full_name_en: "SYNTHETIC HOLDER",
  date_of_birth: "2000-03-24", issue_date: "2025-06-25", expiry_date: "2035-06-25", card_number: "000000001",
};
const input = {
  bytes, mime: "application/pdf", sourceHash, fields, issueDate: fields.issue_date, expiryDate: fields.expiry_date,
};
const front = [
  "UNITED ARAB EMIRATES", "RESIDENT IDENTITY CARD", "ID NUMBER: 784-2000-0000000-0", "NAME: SYNTHETIC HOLDER",
  "DATE OF BIRTH: 24/03/2000", "ISSUING DATE: 25/06/2025", "EXPIRY DATE: 25/06/2035",
];
const reverse = [
  "CARD NUMBER: 000000001", "FAMILY GUARANTOR: SAMPLE GUARDIAN",
  "I<ARE0000000011784200000000000", "0003241F3506259UTO<<<<<<<<<<<5", "HOLDER<<SYNTHETIC<<<<<<<<<<<<<",
];

function page(index: number, lines: string[]) {
  const records = [
    "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
    "1\t1\t0\t0\t0\t0\t0\t0\t1500\t950\t-1\t",
  ];
  lines.forEach((row, i) => {
    let x = 90;
    const y = index === 1 ? 40 + i * 88 : i < 2 ? 50 + i * 160 : 565 + (i - 2) * 105;
    row.split(" ").forEach((value, n) => {
      const width = value.length * (index === 2 && i >= 2 ? 32 : 17);
      records.push([5, 1, 1, 1, i + 1, n + 1, x, y, width, 36, "96.5", value].join("\t"));
      x += width + 12;
    });
  });
  return { page: index, width: 1500, height: 950, digest: String(index).repeat(64), tsv: records.join("\n") };
}

function scan(a = front, b = reverse) {
  return { sourceHash, pages: [page(1, a), page(2, b)] };
}

function respond(data: unknown, failed = false) {
  mock.execFile.mockImplementation((_binary: string, _args: string[], _options: unknown,
    done: (err: Error | null, result: string) => void) => ({
    stdin: {
      once: vi.fn(),
      end: (payload: Buffer) => {
        mock.received(payload);
        done(failed ? new Error("isolated original reader unavailable") : null, JSON.stringify(data));
      },
    },
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-10T09:00:00Z"));
  respond(scan());
});
afterEach(() => { vi.useRealTimers(); });

describe("independent two-sided Emirates ID evidence", () => {
  it("binds visible field locations and checked TD1 to the exact original, without certifying a profile", async () => {
    const result = await readEidPhysicalOriginal(input);
    expect(result.status).toBe("verified");
    if (result.status !== "verified") throw new Error("synthetic proof failed");
    expect(result.eidRoleCitationRevision).toBe("eid-role-citations/1");
    expect(result.physicalEvidence).toMatchObject({
      sourceHash, revision: "eid-physical-original/1", layout: "emirates-id/L3-scan-unlinked", pageCount: 2,
      reverseRole: "family_guarantor", roleCitation: { page: 2, region: "family_guarantor", side: "reverse" },
      fields: {
        emirates_id_number: { page: 1, side: "front", region: "id_number" },
        issuer_country: { page: 1, side: "front" },
        card_number: { page: 2, side: "reverse", region: "card_serial" },
      },
    });
    expect(result.physicalEvidence.td1).toHaveLength(3);
    expect(result.verifiedFields.sort()).toEqual(Object.keys(fields).sort());
    expect(result.sourceFields.card_number).toEqual({ value: "000000001", page: 2 });
    expect(result).not.toHaveProperty("scopedEvidenceProfileRevision");
    expect(result).not.toHaveProperty("reviewVersion");
    expect(JSON.stringify(result.physicalEvidence)).not.toContain(fields.full_name_en);
    expect(JSON.stringify(result.physicalEvidence)).not.toContain(fields.emirates_id_number);
    expect(mock.received).toHaveBeenCalledWith(bytes);
    const [binary, args, options] = mock.execFile.mock.calls[0];
    expect(binary).toBe("/usr/bin/bwrap");
    expect(args).toEqual(expect.arrayContaining(["--unshare-all", "--die-with-parent", "--clearenv", "/usr/bin/prlimit"]));
    expect(options.env).toEqual({ NODE_ENV: "production" });
    expect(options).toMatchObject({ shell: false, timeout: 30000, killSignal: "SIGKILL", maxBuffer: 524288 });
    expect(JSON.stringify(args)).not.toContain(fields.full_name_en);
  });

  it.each([
    { sourceHash: "a".repeat(64) }, { mime: "image/png" }, { bytes: Buffer.from("not a PDF") },
  ])("rejects unbound input before starting a process %#", async patch => {
    expect(await readEidPhysicalOriginal({ ...input, ...patch })).toEqual({ status: "held", reason: "eid_original_unbound" });
    expect(mock.execFile).not.toHaveBeenCalled();
  });

  it("does not start work after cancellation", async () => {
    const abort = new AbortController();
    abort.abort();
    expect((await readEidPhysicalOriginal(input, abort.signal)).status).toBe("held");
    expect(mock.execFile).not.toHaveBeenCalled();
  });

  it("rejects stale output, extra pages, duplicated rasters and incomplete coverage", async () => {
    const [a, b] = scan().pages;
    for (const bad of [
      { sourceHash: "b".repeat(64), pages: [a, b] }, { sourceHash, pages: [a] }, { sourceHash, pages: [a, b, b] },
      { sourceHash, pages: [a, { ...b, page: 1 }] }, { sourceHash, pages: [a, { ...b, digest: a.digest }] },
      { sourceHash, pages: [{ ...a, tsv: a.tsv.replace("96.5", "52.0") }, b] },
      { sourceHash, pages: [{ ...a, tsv: a.tsv.replace("\t90\t40\t", "\t1499\t40\t") }, b] },
    ]) {
      respond(bad);
      expect((await readEidPhysicalOriginal(input)).status).toBe("held");
    }
  });

  it("does not substitute AI fields for missing, conflicting, ambiguous or reordered printed roles", async () => {
    for (const bad of [
      scan(reverse, front), scan(front, front), scan(front.slice(1)), scan([...front, front[2]]),
      scan(front.map(line => line.replace("ISSUING DATE", "EXPIRY DATE"))),
      scan(front.map(line => line.replace("24/03/2000", "31/02/2000"))),
      scan(front.map(line => line.replace("25/06/2025", "01/02/2025"))),
      scan(front, reverse.map(line => line.replace("FAMILY GUARANTOR", "EMPLOYER"))),
      scan(front, reverse.map(line => line.replace("FAMILY GUARANTOR", "GUARANTOR"))),
      scan(front, reverse.map(line => line.replace("SAMPLE GUARDIAN", "NOT APPLICABLE"))),
      scan([...front, "PASSPORT: SAMPLE"]), scan(front, reverse.slice(0, -1)),
    ]) {
      respond(bad);
      expect((await readEidPhysicalOriginal(input)).status).toBe("held");
    }
  });

  it("checks each TD1 digit and rejects unequal sides even if the composite check digit is recalculated", async () => {
    for (const [row, column] of [[2, 14], [3, 6], [3, 14], [3, 29]]) {
      const changed = [...reverse];
      const line = changed[row];
      changed[row] = line.slice(0, column) + "0" + line.slice(column + 1);
      respond(scan(front, changed));
      expect(await readEidPhysicalOriginal(input)).toEqual({ status: "held", reason: "eid_td1_unconfirmed" });
    }
    const other = [...reverse];
    other[2] = "I<ARE0000000011784200000000001";
    other[3] = "0003241F3506259UTO<<<<<<<<<<<2";
    respond(scan(front, other));
    expect(await readEidPhysicalOriginal(input)).toEqual({ status: "held", reason: "eid_td1_unconfirmed" });
  });

  it("rejects valid machine lines paired with different printed identity details or serial", async () => {
    for (const bad of [
      scan(front.map(line => line.replace("SYNTHETIC HOLDER", "DIFFERENT HOLDER"))),
      scan(front.map(line => line.replace("24/03/2000", "25/03/2000"))),
      scan(front.map(line => line.replace("25/06/2035", "26/06/2035"))),
      scan(front, reverse.map(line => line.replace("NUMBER: 000000001", "NUMBER: 000000002"))),
    ]) {
      respond(bad);
      expect(await readEidPhysicalOriginal(input)).toEqual({ status: "held", reason: "eid_td1_unconfirmed" });
    }
  });

  it("compares all claims and both date roles without coercing data or admitting an employer", async () => {
    for (const patch of [{ issuer_country: "OTHER" }, { issuing_country: "OTHER" }, { card_number: "1" },
      { date_of_birth: "2000-03-25" }, { employer: "UNSUPPORTED" }, { employer: 0 }, { full_name_en: "DIFFERENT HOLDER" },
      { emirates_id_number: "784-2000-0000000-1" }, { issue_date: null }, { expiry_date: "2035-06-26" }]) {
      expect(await readEidPhysicalOriginal({ ...input, fields: { ...fields, ...patch } }))
        .toEqual({ status: "held", reason: "eid_comparison_conflict" });
    }
    expect((await readEidPhysicalOriginal({ ...input, issueDate: null })).status).toBe("held");
    expect((await readEidPhysicalOriginal({ ...input, expiryDate: input.issueDate })).status).toBe("held");
  });

  it("keeps all proof unavailable if the sandbox, PDF renderer or OCR fails", async () => {
    respond(scan(), true);
    expect(await readEidPhysicalOriginal(input)).toEqual({ status: "held", reason: "eid_reader_unavailable" });
  });
});
