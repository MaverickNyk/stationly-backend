/**
 * UK bank holidays in England and Wales, from https://www.gov.uk/bank-holidays.
 * Top up roughly once a year.
 *
 * One list, read in two places:
 *  - served to the apps as `explore.fares.bankHolidays` (sduiService.ts): the
 *    Fares card stays Off-Peak all day on these dates. The Android app carries
 *    the same list as a baked-in fallback;
 *  - the National Rail timetable import (railTimetable.ts): trains on these
 *    dates run to a holiday timetable, not the usual one.
 */
export const BANK_HOLIDAYS_EW: readonly string[] = [
    '2026-01-01', '2026-04-03', '2026-04-06', '2026-05-04', '2026-05-25',
    '2026-08-31', '2026-12-25', '2026-12-28',
    '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31',
    '2027-08-30', '2027-12-27', '2027-12-28',
];

/**
 * Whether trains on the service date [ssd] (YYYY-MM-DD) run to a holiday
 * timetable: a bank holiday, or any day from Christmas Eve to 2 January, when
 * many lines run a reduced service or close for engineering work. Read by the
 * timetable import, so a holiday is never taken for what usually runs.
 */
export function isHolidayService(ssd: string): boolean {
    if (BANK_HOLIDAYS_EW.includes(ssd)) return true;
    const monthDay = ssd.slice(5);
    return monthDay >= '12-24' || monthDay <= '01-02';
}
