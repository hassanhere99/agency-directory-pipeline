import { createReadStream } from "node:fs";
import { pipeline, Readable } from "node:stream";
import { parse } from "csv-parse";

export type CsvRecord = { line: number; fields: string[] };

export const ENCODINGS = ["utf-8", "windows-1252"] as const;
export type Encoding = (typeof ENCODINGS)[number];

/** Decodes the file chunk by chunk. A byte that is invalid in the encoding is an error. */
async function* decodeFile(path: string, encoding: Encoding) {
  // TextDecoder also removes a UTF-8 byte order mark.
  const decoder = new TextDecoder(encoding, { fatal: true });
  try {
    for await (const chunk of createReadStream(path)) {
      yield decoder.decode(chunk, { stream: true });
    }
    yield decoder.decode();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw new Error(`${path} is not valid ${encoding}. Try --encoding windows-1252.`);
    }
    throw error;
  }
}

/** Streams the records of a CSV file, header row included, without loading the whole file. */
export async function* readCsv(path: string, encoding: Encoding): AsyncGenerator<CsvRecord> {
  const parser = parse({
    // A row with the wrong number of fields is passed on, so the caller can report it.
    relax_column_count: true,
    skip_empty_lines: true,
    info: true,
  });
  // pipeline destroys the parser on a read error, so the error reaches the loop below.
  pipeline(Readable.from(decodeFile(path, encoding)), parser, () => {});

  for await (const { record, info } of parser) {
    // info.lines is the line the record ends on.
    yield { line: info.lines, fields: record };
  }
}
