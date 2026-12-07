/**
 * Column names in the NCES Common Core of Data LEA directory file (ccd_lea_029_*.csv).
 * This is the only place they are written down. See the README for how they were checked.
 */
export const CCD_COLUMNS = {
  ncesId: "LEAID",
  name: "LEA_NAME",
  state: "ST",
  website: "WEBSITE",
  status: "SY_STATUS_TEXT",
  agencyType: "LEA_TYPE_TEXT",
  schoolYear: "SCHOOL_YEAR",
} as const;

/**
 * SY_STATUS_TEXT values for districts that were not operating at the start of the school
 * year, in lower case. `discover` skips them. Any other value, or none, counts as operating.
 *
 * Checked: NCES groups Inactive (closed temporarily), Closed and Future (expected to open)
 * as nonoperating: https://nces.ed.gov/ccd/tables/202223_summary_1.asp
 * Not checked against NCES: the exact strings. They come from a third party copy of the
 * 2017-18 school level record layout, not the LEA file. See the README.
 */
export const CCD_NOT_OPERATING_STATUSES = ["closed", "inactive", "future"];
