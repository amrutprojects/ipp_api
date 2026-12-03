/*
 * The program's starting masters (an empty database is filled with them; see index.ts). What the Auditor changes later is never
 * overwritten.
 */
export type SeedOption = [code: string, nameEn: string, nameMr: string | null];
export interface SeedDocument {
  code: string;
  nameEn: string;
  nameMr: string;
  required: boolean;
  kind: 'DOCUMENT' | 'VIDEO';
  active: boolean;
}
export interface SeedField {
  key: string;
  labelEn: string;
  labelMr: string;
  type: 'TEXT' | 'TEXTAREA' | 'NUMBER' | 'DATE' | 'DROPDOWN';
  required: boolean;
}

export const STATE = { code: 'MH', name: 'Maharashtra' };

/* The 36 districts of Maharashtra. */
export const DISTRICTS: [code: string, name: string][] = [
  ['AHL', 'Ahilyanagar'],
  ['AKO', 'Akola'],
  ['AMR', 'Amravati'],
  ['BEE', 'Beed'],
  ['BHA', 'Bhandara'],
  ['BUL', 'Buldhana'],
  ['CHA', 'Chandrapur'],
  ['CSN', 'Chhatrapati Sambhajinagar'],
  ['DHA', 'Dharashiv'],
  ['DHU', 'Dhule'],
  ['GAD', 'Gadchiroli'],
  ['GON', 'Gondia'],
  ['HIN', 'Hingoli'],
  ['JAL', 'Jalgaon'],
  ['JLN', 'Jalna'],
  ['KOL', 'Kolhapur'],
  ['LAT', 'Latur'],
  ['MUC', 'Mumbai City'],
  ['MUS', 'Mumbai Suburban'],
  ['NAG', 'Nagpur'],
  ['NAN', 'Nanded'],
  ['NDB', 'Nandurbar'],
  ['NAS', 'Nashik'],
  ['PAL', 'Palghar'],
  ['PAR', 'Parbhani'],
  ['PUN', 'Pune'],
  ['RAI', 'Raigad'],
  ['RAT', 'Ratnagiri'],
  ['SAN', 'Sangli'],
  ['SAT', 'Satara'],
  ['SIN', 'Sindhudurg'],
  ['SOL', 'Solapur'],
  ['THA', 'Thane'],
  ['WAR', 'Wardha'],
  ['WAS', 'Washim'],
  ['YAV', 'Yavatmal'],
];

/* The choices of each dropdown, in order. */
export const OPTIONS: Record<string, SeedOption[]> = {
  CASTE: [
    ['SAR01', 'Maratha', 'मराठा'],
    ['SAR02', 'Maratha-Kunbi', 'मराठा-कुणबी'],
    ['SAR03', 'Kunbi-Maratha', 'कुणबी-मराठा'],
  ],
  EDUCATION: [
    ['BA', 'B.A.', null],
    ['BCOM', 'B.Com', null],
    ['BE_BTECH', 'B.E. / B.Tech', null],
    ['BSC', 'B.Sc', null],
    ['BBA', 'BBA', null],
    ['BCA', 'BCA', null],
    ['DIPLOMA', 'Diploma', null],
    ['HSC', 'HSC (12th)', null],
    ['ITI', 'ITI', null],
    ['MA', 'M.A.', null],
    ['MCOM', 'M.Com', null],
    ['ME_MTECH', 'M.E. / M.Tech', null],
    ['MSC', 'M.Sc', null],
    ['MBA', 'MBA', null],
    ['MCA', 'MCA', null],
    ['GRAD_OTHER', 'Other Graduate', null],
    ['PG_OTHER', 'Other Post Graduate', null],
    ['SSC', 'SSC (10th)', null],
  ],
  REGION: [
    ['AHL', 'Ahilyanagar', null],
    ['AKO', 'Akola', null],
    ['AMR', 'Amravati', null],
    ['BEE', 'Beed', null],
    ['BHA', 'Bhandara', null],
    ['BUL', 'Buldhana', null],
    ['CHA', 'Chandrapur', null],
    ['CSN', 'Chhatrapati Sambhajinagar', null],
    ['DHA', 'Dharashiv', null],
    ['DHU', 'Dhule', null],
    ['GAD', 'Gadchiroli', null],
    ['GON', 'Gondia', null],
    ['HIN', 'Hingoli', null],
    ['JAL', 'Jalgaon', null],
    ['JLN', 'Jalna', null],
    ['KOL', 'Kolhapur', null],
    ['LAT', 'Latur', null],
    ['MUC', 'Mumbai City', null],
    ['MUS', 'Mumbai Suburban', null],
    ['NAG', 'Nagpur', null],
    ['NAN', 'Nanded', null],
    ['NDB', 'Nandurbar', null],
    ['NAS', 'Nashik', null],
    ['PAL', 'Palghar', null],
    ['PAR', 'Parbhani', null],
    ['PUN', 'Pune', null],
    ['RAI', 'Raigad', null],
    ['RAT', 'Ratnagiri', null],
    ['SAN', 'Sangli', null],
    ['SAT', 'Satara', null],
    ['SIN', 'Sindhudurg', null],
    ['SOL', 'Solapur', null],
    ['THA', 'Thane', null],
    ['WAR', 'Wardha', null],
    ['WAS', 'Washim', null],
    ['YAV', 'Yavatmal', null],
  ],
  RELIGION: [['हिंदू', 'Hindu', 'हिंदू']],
  GENDER: [
    ['Male', 'Male', 'पुरुष'],
    ['Female', 'Female', 'स्त्री'],
    ['Transgender', 'Transgender', 'तृतीयपंथी'],
  ],
  MARITAL_STATUS: [
    ['Unmarried', 'Unmarried', 'अविवाहित'],
    ['Married', 'Married', 'विवाहित'],
  ],
  EDUCATIONAL_STATUS: [
    ['Third Year', 'Third Year', 'तृतीय वर्ष'],
    ['Final Year', 'Final Year', 'अंतिम वर्ष'],
    ['Completed', 'Completed', 'पूर्ण'],
  ],
  GRADING_TYPE: [
    ['PERCENTAGE', 'Percentage', 'टक्केवारी'],
    ['CGPA', 'CGPA', 'सीजीपीए'],
  ],
  CGPA_SCALE: [
    ['4', '4', null],
    ['5', '5', null],
    ['10', '10', null],
  ],
  QUALIFICATION_CLASS: [
    ['Distinction', 'Distinction', 'विशेष प्रावीण्य'],
    ['First Class', 'First Class', 'प्रथम श्रेणी'],
    ['Higher Second Class', 'Higher Second Class', 'उच्च द्वितीय श्रेणी'],
    ['Second Class', 'Second Class', 'द्वितीय श्रेणी'],
    ['Pass Class', 'Pass Class', 'उत्तीर्ण श्रेणी'],
  ],
  TECHNOLOGY: [
    ['T01', 'Data Analytics & Business Intelligence', null],
    ['T02', 'Graphic Design & Digital Branding', null],
    ['T03', 'Web Design & Development', null],
    ['T04', 'Application Development', null],
    ['T05', 'IT Infrastructure & Smart Technologies', null],
    ['T06', 'Retail & E-Commerce Management', null],
    ['T07', 'Cyber Security', null],
    ['T08', 'AI/ML Engineer', null],
    ['T09', 'Data Scientist', null],
    ['T10', 'Social Media Marketing / Digital Marketing', null],
    ['T11', 'Blockchain', null],
    ['T12', 'Office Process Automation (OPA)', null],
  ],
  /* Student tracking: the status of a follow-up (also made by migration 0016 for a database that has follow-ups already). */
  FOLLOW_UP_STATUS: [
    ['PENDING', 'Pending follow-up', null],
    ['CALLED', 'Follow-up call', null],
    ['SECOND_CALL', 'Second follow-up', null],
    ['FORM_FILLED', 'Form filled', null],
  ],
};

/* The documents of step 3. One that is not asked for today starts switched off. */
export const DOCUMENTS: SeedDocument[] = [
  { code: 'PHOTO', nameEn: 'Photo', nameMr: 'छायाचित्र', required: true, kind: 'DOCUMENT', active: true },
  { code: 'SIGNATURE', nameEn: 'Signature', nameMr: 'स्वाक्षरी', required: true, kind: 'DOCUMENT', active: true },
  { code: 'AADHAAR_CARD', nameEn: 'Aadhar Card', nameMr: 'आधार कार्ड', required: true, kind: 'DOCUMENT', active: true },
  {
    code: 'AADHAAR_PHOTO',
    nameEn: 'Applicant Photograph with Aadhaar',
    nameMr: 'आधार कार्डसह अर्जदाराचे छायाचित्र',
    required: true,
    kind: 'DOCUMENT',
    active: true,
  },
  {
    code: 'APPLICANT_VIDEO',
    nameEn: 'Applicant Video with Aadhaar',
    nameMr: 'आधार कार्डसह अर्जदाराचा व्हिडिओ',
    required: false,
    kind: 'VIDEO',
    active: true,
  },
  { code: 'PAN_CARD', nameEn: 'PAN Card', nameMr: 'पॅन कार्ड', required: true, kind: 'DOCUMENT', active: true },
  {
    code: 'HSC_DIPLOMA',
    nameEn: '12th Pass Or 3 Years Diploma Pass Marksheet / Certificate',
    nameMr: '१२ वी उत्तीर्ण किंवा ३ वर्षांची पदविका उत्तीर्ण गुणपत्रिका / प्रमाणपत्र',
    required: true,
    kind: 'DOCUMENT',
    active: false,
  },
  {
    code: 'EDU_CERT',
    nameEn: 'Highest Qualification Certificate / Marksheet',
    nameMr: 'सर्वोच्च पात्रतेचे प्रमाणपत्र / गुणपत्रिका',
    required: true,
    kind: 'DOCUMENT',
    active: true,
  },
  { code: 'INCOME_EWS', nameEn: 'EWS Certificate', nameMr: 'ईडब्ल्यूएस प्रमाणपत्र', required: true, kind: 'DOCUMENT', active: true },
  {
    code: 'SCHOOL_LEAVING',
    nameEn: 'School Leaving Certificate / Transfer Certificate',
    nameMr: 'शाळा सोडल्याचा दाखला / स्थलांतर प्रमाणपत्र',
    required: true,
    kind: 'DOCUMENT',
    active: true,
  },
  {
    code: 'DOMICILE',
    nameEn: 'Domicile of Certificate Maharashtra',
    nameMr: 'महाराष्ट्र अधिवास प्रमाणपत्र',
    required: true,
    kind: 'DOCUMENT',
    active: true,
  },
];

/* The fields of steps 1 and 2, as they start: the Auditor can change each of them (program/built-in.ts). */
export const FIELDS: Record<1 | 2, SeedField[]> = {
  1: [
    { key: 'first_name', labelEn: 'First Name', labelMr: 'पहिले नाव', type: 'TEXT', required: true },
    { key: 'last_name', labelEn: 'Last Name', labelMr: 'आडनाव', type: 'TEXT', required: true },
    { key: 'father_name', labelEn: 'Father Name', labelMr: 'वडिलांचे नाव', type: 'TEXT', required: true },
    { key: 'mother_name', labelEn: 'Mother Name', labelMr: 'आईचे नाव', type: 'TEXT', required: true },
    { key: 'email', labelEn: 'Email', labelMr: 'ईमेल आयडी', type: 'TEXT', required: true },
    { key: 'date_of_birth', labelEn: 'Date of Birth', labelMr: 'जन्मतारीख', type: 'DATE', required: true },
    { key: 'current_address', labelEn: 'Current Address', labelMr: 'सध्याचा पत्ता', type: 'TEXTAREA', required: true },
    {
      key: 'permanent_address',
      labelEn: 'Permanent Address',
      labelMr: 'कायमचा पत्ता',
      type: 'TEXTAREA',
      required: true,
    },
    { key: 'landmark', labelEn: 'Landmark', labelMr: 'जवळची खूण', type: 'TEXT', required: false },
    { key: 'pin_code', labelEn: 'PIN Code', labelMr: 'पिन कोड', type: 'TEXT', required: true },
    { key: 'district_id', labelEn: 'District', labelMr: 'जिल्हा', type: 'DROPDOWN', required: true },
    { key: 'taluka', labelEn: 'Taluka', labelMr: 'तालुका', type: 'TEXT', required: false },
    { key: 'aadhaar_number', labelEn: 'Aadhaar Number', labelMr: 'आधार क्रमांक', type: 'TEXT', required: true },
    { key: 'mobile_number', labelEn: 'Mobile Number', labelMr: 'मोबाईल क्रमांक', type: 'TEXT', required: true },
    { key: 'religion', labelEn: 'Religion', labelMr: 'धर्म', type: 'DROPDOWN', required: true },
    { key: 'caste_id', labelEn: 'Caste', labelMr: 'जात', type: 'DROPDOWN', required: true },
    { key: 'gender', labelEn: 'Gender', labelMr: 'लिंग', type: 'DROPDOWN', required: true },
    { key: 'marital_status', labelEn: 'Marital Status', labelMr: 'वैवाहिक स्थिती', type: 'DROPDOWN', required: true },
    {
      key: 'alternate_mobile_number',
      labelEn: 'Alternate Mobile Number',
      labelMr: 'पर्यायी मोबाईल क्रमांक',
      type: 'TEXT',
      required: false,
    },
    {
      key: 'alternate_email',
      labelEn: 'Alternate Email',
      labelMr: 'पर्यायी ईमेल आयडी',
      type: 'TEXT',
      required: false,
    },
    {
      key: 'disability_status',
      labelEn: 'Person with Disability',
      labelMr: 'दिव्यांग व्यक्ती',
      type: 'DROPDOWN',
      required: true,
    },
    {
      key: 'disability_type',
      labelEn: 'Type of Disability',
      labelMr: 'दिव्यांगत्वाचा प्रकार',
      type: 'TEXT',
      required: true,
    },
    {
      key: 'disability_certificate_number',
      labelEn: 'Disability Certificate Number',
      labelMr: 'दिव्यांग प्रमाणपत्र क्रमांक',
      type: 'TEXT',
      required: true,
    },
  ],
  2: [
    { key: 'region_id', labelEn: 'Course District', labelMr: 'अभ्यासक्रमाचा जिल्हा', type: 'DROPDOWN', required: true },
    { key: 'centre_id', labelEn: 'Center Name', labelMr: 'केंद्राचे नाव', type: 'DROPDOWN', required: true },
    { key: 'technology', labelEn: 'Technology', labelMr: 'तंत्रज्ञान', type: 'DROPDOWN', required: true },
    {
      key: 'education_id',
      labelEn: 'Education Qualification',
      labelMr: 'शैक्षणिक पात्रता',
      type: 'DROPDOWN',
      required: true,
    },
    {
      key: 'educational_status',
      labelEn: 'Educational Status',
      labelMr: 'शैक्षणिक स्थिती',
      type: 'DROPDOWN',
      required: true,
    },
    {
      key: 'qualification_name',
      labelEn: 'Qualification Name',
      labelMr: 'पात्रतेचे नाव',
      type: 'TEXT',
      required: true,
    },
    {
      key: 'qualification_stream',
      labelEn: 'Subject / Stream / Branch',
      labelMr: 'विषय / शाखा',
      type: 'TEXT',
      required: true,
    },
    {
      key: 'qualification_board',
      labelEn: 'College Name',
      labelMr: 'महाविद्यालयाचे नाव',
      type: 'TEXT',
      required: true,
    },
    {
      key: 'qualification_completed_on',
      labelEn: 'Qualification Completed On',
      labelMr: 'पात्रता पूर्ण झाल्याची तारीख',
      type: 'DATE',
      required: true,
    },
    { key: 'grading_type', labelEn: 'Grading Type', labelMr: 'गुणांकन प्रकार', type: 'DROPDOWN', required: true },
    { key: 'cgpa_scale', labelEn: 'CGPA Scale', labelMr: 'सीजीपीए मापन', type: 'DROPDOWN', required: true },
    { key: 'score', labelEn: 'Score', labelMr: 'गुण', type: 'NUMBER', required: true },
    { key: 'qualification_class', labelEn: 'Class / Division', labelMr: 'श्रेणी', type: 'DROPDOWN', required: true },
  ],
};
