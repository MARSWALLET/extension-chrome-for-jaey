import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { createSpreadsheetBuffer } from "./office.js";

describe("office helpers", () => {
  it("creates an XLSX workbook and reads rows back accurately", () => {
    const { buffer, mimeType, fileName } = createSpreadsheetBuffer({
      name: "expenses",
      sheets: [
        {
          name: "Q1",
          rows: [
            ["Item", "Amount"],
            ["Hosting", 25],
            ["Domain", 12],
          ],
        },
      ],
    });
    expect(fileName).toBe("expenses.xlsx");
    expect(mimeType).toContain("spreadsheetml");

    const wb = XLSX.read(buffer, { type: "buffer" });
    expect(wb.SheetNames).toEqual(["Q1"]);
    const csv = XLSX.utils.sheet_to_csv(wb.Sheets.Q1!);
    expect(csv).toContain("Hosting,25");
    expect(csv).toContain("Domain,12");
  });

  it("creates a CSV file when format is csv", () => {
    const { buffer, mimeType, fileName } = createSpreadsheetBuffer({
      name: "report",
      format: "csv",
      sheets: [{ rows: [["Name", "Score"], ["Ada", 99]] }],
    });
    expect(fileName).toBe("report.csv");
    expect(mimeType).toBe("text/csv");
    expect(buffer.toString("utf8")).toContain("Ada,99");
  });
});
