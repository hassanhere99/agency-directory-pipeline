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
