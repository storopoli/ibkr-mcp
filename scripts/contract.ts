import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { FlexError, kinds } from "../src/schema.ts";
import { parseStatement, parseXML } from "../src/xml.ts";

const directory = process.env.FLEX_FIXTURE_DIR;
const account = process.env.IBKR_ACCOUNT_ID;
if (!directory || !account) {
  console.error("Set FLEX_FIXTURE_DIR and IBKR_ACCOUNT_ID before running the local contract check.");
  process.exitCode = 1;
} else {
  for (const kind of kinds) {
    try {
      const data = await readFile(join(directory, kind + ".xml"), "utf8");
      parseStatement(parseXML(data).FlexQueryResponse, kind, account);
      console.log(kind, "OK");
    } catch (error) {
      console.error(
        kind,
        error instanceof FlexError ? error.detail.message : "Unable to read or validate the private export.",
      );
      process.exitCode = 1;
    }
  }
}
