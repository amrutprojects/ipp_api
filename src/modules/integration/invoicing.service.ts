import { rows } from '../../db/pool';
import { PROGRAM_TITLE } from '../../program/constants';
import { executionStatus } from '../panel/batches.service';

interface StartedRow {
  id: string;
  code: string;
  name: string;
  size: number;
  students: number;
  start_date: string | null;
  end_date: string | null;
  started_at: Date;
  ended_at: Date | null;
  updated_at: Date;
  course_id: string | null;
  course_code: string | null;
  course_name: string | null;
  centre_id: string;
  centre_code: string;
  centre_name: string;
  district_id: string;
  district_name: string;
}

/*
 * Every batch that was started and is not deleted, with the ids of the batch, its course (technology), centre and district;
 * an ended one stays in the list, which is how its end is known. `from` = only those whose start date is on or after that
 * day (a batch started before the start asked for dates has none, so it is then left out).
 * The students are only counted, as on the batch's page: no data of a student or a panel user is ever read here.
 */
export async function startedBatches(from: string | null) {
  const list = await rows<StartedRow>(
    `SELECT b.id, b.code, b.name, b.size, b.start_date, b.end_date, b.started_at, b.ended_at, b.updated_at,
            t.id AS course_id, t.code AS course_code, t.name_en AS course_name,
            c.id AS centre_id, c.code AS centre_code, c.name AS centre_name,
            d.id AS district_id, d.name AS district_name,
            (SELECT count(*)::int FROM applications p WHERE p.batch_id = b.id AND p.deleted_at IS NULL) AS students
     FROM batches b
     JOIN centres c ON c.id = b.centre_id
     JOIN districts d ON d.id = b.district_id
     LEFT JOIN program_options t ON t.id = b.technology_id
     WHERE b.deleted_at IS NULL AND b.started_at IS NOT NULL AND ($1::date IS NULL OR b.start_date >= $1::date)
     ORDER BY b.started_at, b.id`,
    [from],
  );
  return list.map((b) => ({
    id: b.id,
    code: b.code,
    name: b.name,
    status: executionStatus(b, true),
    program: { code: 'IPP', name: PROGRAM_TITLE },
    course: b.course_id ? { id: b.course_id, code: b.course_code, name: b.course_name } : null,
    centre: { id: b.centre_id, code: b.centre_code, name: b.centre_name },
    district: { id: b.district_id, name: b.district_name },
    size: b.size,
    students: b.students,
    /* Days without a time. The end date is the planned one until the batch is ended (ended_at), then the real one. */
    start_date: b.start_date,
    end_date: b.end_date,
    started_at: b.started_at,
    ended_at: b.ended_at,
    updated_at: b.updated_at,
  }));
}
