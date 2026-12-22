/*
 * A student's name as it is shown, searched and sorted everywhere: the lists, the student's page, the officers' screens, the
 * batches and every export. It is read from the form (applications.data), so a name changed in the form shows at once,
 * submitted or not; showing it writes nothing (program/account-details.ts copies it to the sign-in account when it is saved).
 *
 *   first name    the form's, else the account's
 *   middle part   the form's Father Name, else the account's middle name; without the last name when it ends with it
 *                 ("Suresh Patil" of a Patil is "Suresh")
 *   last name     the form's, else the account's
 *
 * A part with nothing but spaces is missing. `a` = the account and `p` = its application (it may be missing), in the query.
 */
const SPACES = `E' \\t\\r\\n\\u00a0'`;
/* The middle part of a Father Name: without the last name it ends with (as `father` below, for a value to be stored). */
export function middleNameOf(fatherName: string, lastName: string): string {
  const [father, last] = [` ${fatherName.trim()}`, ` ${lastName.trim()}`];
  const repeats = last.length > 1 && father.toLowerCase().endsWith(last.toLowerCase());
  return (repeats ? father.slice(0, -last.length) : father).trim();
}

const filled = (value: string) => `nullif(btrim(${value}, ${SPACES}), '')`;

export function studentName(a = 'a', p = 'p') {
  const first = `coalesce(${filled(`${p}.data ->> 'first_name'`)}, ${a}.first_name)`;
  const last = `coalesce(${filled(`${p}.data ->> 'last_name'`)}, ${a}.last_name)`;
  /* The space before the father name lets one that is the last name alone end with it as well. */
  const father = `CASE WHEN lower(right(n.father, length(n.last) + 1)) = lower(' ' || n.last)
      THEN left(n.father, -(length(n.last) + 1)) ELSE n.father END`;
  return {
    first,
    last,
    /* First and last name only: a search finds "Asha Patil" too. */
    short: `(${first} || ' ' || ${last})`,
    /* OFFSET 0: the parts are worked out once for a student. */
    full: `(SELECT n.first || coalesce(' ' || coalesce(${filled(father)}, ${filled('n.middle')}), '') || ' ' || n.last
      FROM (SELECT ${first} AS first, ${last} AS last, ' ' || ${filled(`${p}.data ->> 'father_name'`)} AS father,
                   ${a}.middle_name AS middle OFFSET 0) n)`,
  };
}
