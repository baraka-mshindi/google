import { GoogleLibError } from "../core/errors.js";
import { loadPeer } from "../core/peer.js";
import { type PeerAuthModule, peerAuthClient } from "../core/peer-auth.js";

// Hand-rolled subsets of the Sheets v4 shapes the transport carries, so no
// declaration outside /sheets imports the optional `@googleapis/sheets` peer
// (like Calendar's `GEvent`). Google's own `sheets_v4` types are assignable to
// them (checked in test/sheets/google-types.typecheck.ts).

export type GValueRange = {
  range?: string | null;
  values?: unknown[][] | null;
};

/** 0-based, half-open; an omitted side is open. */
export type GGridRange = {
  sheetId?: number | null;
  startRowIndex?: number | null;
  endRowIndex?: number | null;
  startColumnIndex?: number | null;
  endColumnIndex?: number | null;
};

export type GSheetProperties = {
  sheetId?: number | null;
  title?: string | null;
  index?: number | null;
  hidden?: boolean | null;
  gridProperties?: {
    rowCount?: number | null;
    columnCount?: number | null;
    frozenRowCount?: number | null;
    frozenColumnCount?: number | null;
  } | null;
};

export type GNamedRange = {
  namedRangeId?: string | null;
  name?: string | null;
  range?: GGridRange | null;
};

export type GProtectedRange = {
  protectedRangeId?: number | null;
  range?: GGridRange | null;
  description?: string | null;
  warningOnly?: boolean | null;
};

/** The parts of a `spreadsheets.get` response the library reads. */
export type GSpreadsheet = {
  spreadsheetId?: string | null;
  properties?: {
    title?: string | null;
    locale?: string | null;
    timeZone?: string | null;
  } | null;
  sheets?:
    | {
        properties?: GSheetProperties | null;
        protectedRanges?: GProtectedRange[] | null;
      }[]
    | null;
  namedRanges?: GNamedRange[] | null;
};

/** One `batchUpdate` request (`sheets_v4.Schema$Request`), passed through as-is. */
export type GRequest = object;

/**
 * One `batchUpdate` reply (`sheets_v4.Schema$Response`), passed through as-is.
 * Only the replies that carry ids are spelled out.
 */
export type GResponse = {
  addSheet?: { properties?: GSheetProperties | null } | null;
  duplicateSheet?: { properties?: GSheetProperties | null } | null;
  addNamedRange?: { namedRange?: GNamedRange | null } | null;
  addProtectedRange?: { protectedRange?: GProtectedRange | null } | null;
};

type Target = {
  accessToken: string;
  spreadsheetId: string;
  /** Aborted when `requestTimeoutMs` runs out. */
  signal?: AbortSignal;
};

export type RenderOption = "FORMATTED_VALUE" | "UNFORMATTED_VALUE" | "FORMULA";
export type InputOption = "RAW" | "USER_ENTERED";

/**
 * One method per Sheets API call the library makes. Implementations throw
 * Google's errors as-is; the retry wrapper classifies and sanitizes them.
 */
export interface SheetsTransport {
  getSpreadsheet(p: Target & { fields: string }): Promise<GSpreadsheet>;
  valuesGet(
    p: Target & { range: string; valueRenderOption: RenderOption },
  ): Promise<GValueRange>;
  valuesBatchGet(
    p: Target & { ranges: string[]; valueRenderOption: RenderOption },
  ): Promise<{ valueRanges?: GValueRange[] | null }>;
  valuesUpdate(
    p: Target & {
      range: string;
      values: unknown[][];
      valueInputOption: InputOption;
    },
  ): Promise<{ updatedRange?: string | null; updatedCells?: number | null }>;
  valuesBatchUpdate(
    p: Target & {
      data: { range: string; values: unknown[][] }[];
      valueInputOption: InputOption;
    },
  ): Promise<{ totalUpdatedCells?: number | null }>;
  valuesAppend(
    p: Target & {
      range: string;
      values: unknown[][];
      valueInputOption: InputOption;
      insertDataOption: "INSERT_ROWS" | "OVERWRITE";
    },
  ): Promise<{ updates?: { updatedRange?: string | null } | null }>;
  valuesBatchClear(p: Target & { ranges: string[] }): Promise<void>;
  batchUpdate(
    p: Target & { requests: GRequest[] },
  ): Promise<{ replies?: GResponse[] | null }>;
}

/** Field mask for `getInfo()`: structure only, never cell data. */
export const INFO_FIELDS =
  "spreadsheetId,properties(title,locale,timeZone),sheets(properties(sheetId,title,index,hidden,gridProperties(rowCount,columnCount,frozenRowCount,frozenColumnCount)),protectedRanges(protectedRangeId,range,description,warningOnly)),namedRanges(namedRangeId,name,range)";

/** Field mask for resolving tab titles and ids. */
export const TAB_FIELDS = "sheets.properties(sheetId,title)";

type Call<D> = (
  params: Record<string, unknown>,
  options?: { signal?: AbortSignal },
) => Promise<{ data: D }>;

/** The trailing per-request gaxios options argument, present only with a signal. */
const aborting = (
  signal: AbortSignal | undefined,
): [] | [{ signal: AbortSignal }] => (signal ? [{ signal }] : []);
type SheetsApi = {
  spreadsheets: {
    get: Call<GSpreadsheet>;
    batchUpdate: Call<{ replies?: GResponse[] | null }>;
    values: {
      get: Call<GValueRange>;
      batchGet: Call<{ valueRanges?: GValueRange[] | null }>;
      update: Call<{
        updatedRange?: string | null;
        updatedCells?: number | null;
      }>;
      batchUpdate: Call<{ totalUpdatedCells?: number | null }>;
      append: Call<{ updates?: { updatedRange?: string | null } | null }>;
      batchClear: Call<unknown>;
    };
  };
};
type SheetsModule = {
  sheets(opts: { version: "v4"; auth: unknown }): SheetsApi;
};

/**
 * The Sheets client could not be built (peer failed to load or construct), so no
 * request reached Google. Internal: the retry wrapper turns it into a sanitized
 * `GoogleApiError(0, "client_init_failed")`, never `SheetsWriteOutcomeUnknownError`.
 */
export class SheetsClientInitError extends Error {
  constructor(cause: unknown) {
    super("Could not create the Google Sheets client", { cause });
    this.name = "SheetsClientInitError";
  }
}

/**
 * Talks to the Google Sheets API v4. Errors are thrown as-is (gaxios errors
 * carry the bearer token); the retry wrapper classifies them so only sanitized
 * GoogleLibError instances leave the library.
 */
export function createSheetsApiTransport(): SheetsTransport {
  const client = async (accessToken: string): Promise<SheetsApi> => {
    try {
      const mod = await loadPeer<
        Partial<SheetsModule> & { default?: SheetsModule }
      >("@googleapis/sheets");
      const peer = (mod.sheets ? mod : mod.default) as SheetsModule &
        PeerAuthModule;
      const { sheets } = peer;
      const auth = peerAuthClient(peer, accessToken);
      return sheets({ version: "v4", auth });
    } catch (err) {
      // Nothing has been sent yet: mark it so a write is not reported as
      // "maybe applied" (I10). MissingPeerDependencyError passes through.
      if (err instanceof GoogleLibError) throw err;
      throw new SheetsClientInitError(err);
    }
  };

  return {
    async getSpreadsheet({ accessToken, spreadsheetId, fields, signal }) {
      const api = await client(accessToken);
      const { data } = await api.spreadsheets.get(
        {
          spreadsheetId,
          fields,
          includeGridData: false,
        },
        ...aborting(signal),
      );
      return data;
    },
    async valuesGet({
      accessToken,
      spreadsheetId,
      range,
      valueRenderOption,
      signal,
    }) {
      const api = await client(accessToken);
      const { data } = await api.spreadsheets.values.get(
        {
          spreadsheetId,
          range,
          valueRenderOption,
        },
        ...aborting(signal),
      );
      return data;
    },
    async valuesBatchGet({
      accessToken,
      spreadsheetId,
      ranges,
      valueRenderOption,
      signal,
    }) {
      const api = await client(accessToken);
      const { data } = await api.spreadsheets.values.batchGet(
        {
          spreadsheetId,
          ranges,
          valueRenderOption,
        },
        ...aborting(signal),
      );
      return data;
    },
    async valuesUpdate({
      accessToken,
      spreadsheetId,
      range,
      values,
      valueInputOption,
      signal,
    }) {
      const api = await client(accessToken);
      const { data } = await api.spreadsheets.values.update(
        {
          spreadsheetId,
          range,
          valueInputOption,
          requestBody: { values },
        },
        ...aborting(signal),
      );
      return data;
    },
    async valuesBatchUpdate({
      accessToken,
      spreadsheetId,
      data: rows,
      valueInputOption,
      signal,
    }) {
      const api = await client(accessToken);
      const { data } = await api.spreadsheets.values.batchUpdate(
        {
          spreadsheetId,
          requestBody: { valueInputOption, data: rows },
        },
        ...aborting(signal),
      );
      return data;
    },
    async valuesAppend({
      accessToken,
      spreadsheetId,
      range,
      values,
      valueInputOption,
      insertDataOption,
      signal,
    }) {
      const api = await client(accessToken);
      const { data } = await api.spreadsheets.values.append(
        {
          spreadsheetId,
          range,
          valueInputOption,
          insertDataOption,
          requestBody: { values },
        },
        ...aborting(signal),
      );
      return data;
    },
    async valuesBatchClear({ accessToken, spreadsheetId, ranges, signal }) {
      const api = await client(accessToken);
      await api.spreadsheets.values.batchClear(
        {
          spreadsheetId,
          requestBody: { ranges },
        },
        ...aborting(signal),
      );
    },
    async batchUpdate({ accessToken, spreadsheetId, requests, signal }) {
      const api = await client(accessToken);
      const { data } = await api.spreadsheets.batchUpdate(
        {
          spreadsheetId,
          requestBody: { requests, includeSpreadsheetInResponse: false },
        },
        ...aborting(signal),
      );
      return data;
    },
  };
}
