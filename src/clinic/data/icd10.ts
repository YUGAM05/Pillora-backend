/**
 * Starter ICD-10 list for diagnosis search: common outpatient conditions in
 * Indian general practice. Codes and titles follow ICD-10-CM (US public
 * domain), which matches WHO ICD-10 at the 3–4 character level used here.
 * The list is open question 2 in docs/clinic-mvp-architecture.md: it can be
 * replaced by a full list without changing the API (GET /api/clinic/icd10?q=).
 */
export const ICD10: [string, string][] = [
    ['A01.0', 'Typhoid fever'], ['A06.0', 'Acute amoebic dysentery'], ['A09', 'Infectious gastroenteritis and colitis, unspecified'],
    ['A15.0', 'Tuberculosis of lung'], ['A90', 'Dengue fever'], ['A91', 'Dengue haemorrhagic fever'], ['A92.0', 'Chikungunya virus disease'],
    ['B01.9', 'Varicella (chickenpox) without complication'], ['B05.9', 'Measles without complication'], ['B15.9', 'Hepatitis A without hepatic coma'],
    ['B16.9', 'Acute hepatitis B'], ['B18.1', 'Chronic viral hepatitis B'], ['B18.2', 'Chronic viral hepatitis C'], ['B20', 'HIV disease'],
    ['B35.4', 'Tinea corporis'], ['B35.6', 'Tinea cruris'], ['B37.0', 'Candidal stomatitis (oral thrush)'], ['B37.3', 'Candidiasis of vulva and vagina'],
    ['B50.9', 'Plasmodium falciparum malaria, unspecified'], ['B51.9', 'Plasmodium vivax malaria without complication'], ['B54', 'Malaria, unspecified'],
    ['B82.9', 'Intestinal parasitism, unspecified'], ['B86', 'Scabies'], ['D50.9', 'Iron deficiency anaemia, unspecified'], ['D64.9', 'Anaemia, unspecified'],
    ['E03.9', 'Hypothyroidism, unspecified'], ['E05.90', 'Hyperthyroidism (thyrotoxicosis), unspecified'], ['E10.9', 'Type 1 diabetes mellitus without complications'],
    ['E11.9', 'Type 2 diabetes mellitus without complications'], ['E11.65', 'Type 2 diabetes mellitus with hyperglycaemia'], ['E11.40', 'Type 2 diabetes mellitus with diabetic neuropathy'],
    ['E28.2', 'Polycystic ovarian syndrome'], ['E55.9', 'Vitamin D deficiency, unspecified'], ['E53.8', 'Vitamin B12 deficiency'], ['E66.9', 'Obesity, unspecified'],
    ['E78.5', 'Hyperlipidaemia, unspecified'], ['E86.0', 'Dehydration'], ['E87.6', 'Hypokalaemia'], ['F32.9', 'Depressive episode, unspecified'],
    ['F41.1', 'Generalized anxiety disorder'], ['F41.9', 'Anxiety disorder, unspecified'], ['F51.0', 'Insomnia not due to a substance'], ['G40.909', 'Epilepsy, unspecified'],
    ['G43.909', 'Migraine, unspecified'], ['G44.209', 'Tension-type headache, unspecified'], ['G47.33', 'Obstructive sleep apnoea'], ['G51.0', 'Bell\'s palsy'],
    ['G56.00', 'Carpal tunnel syndrome'], ['H10.9', 'Conjunctivitis, unspecified'], ['H52.4', 'Presbyopia'], ['H60.9', 'Otitis externa, unspecified'],
    ['H66.90', 'Otitis media, unspecified'], ['H61.20', 'Impacted cerumen (ear wax)'], ['H81.10', 'Benign paroxysmal positional vertigo'], ['I10', 'Essential (primary) hypertension'],
    ['I20.9', 'Angina pectoris, unspecified'], ['I21.9', 'Acute myocardial infarction, unspecified'], ['I25.10', 'Coronary artery disease'], ['I48.91', 'Atrial fibrillation, unspecified'],
    ['I50.9', 'Heart failure, unspecified'], ['I63.9', 'Cerebral infarction (stroke), unspecified'], ['I83.90', 'Varicose veins of lower limbs'], ['I84', 'Haemorrhoids'],
    ['J00', 'Acute nasopharyngitis (common cold)'], ['J01.90', 'Acute sinusitis, unspecified'], ['J02.9', 'Acute pharyngitis, unspecified'], ['J03.90', 'Acute tonsillitis, unspecified'],
    ['J06.9', 'Acute upper respiratory infection, unspecified'], ['J11.1', 'Influenza with other respiratory manifestations'], ['J18.9', 'Pneumonia, unspecified organism'],
    ['J20.9', 'Acute bronchitis, unspecified'], ['J30.9', 'Allergic rhinitis, unspecified'], ['J32.9', 'Chronic sinusitis, unspecified'], ['J44.9', 'Chronic obstructive pulmonary disease, unspecified'],
    ['J45.909', 'Asthma, unspecified'], ['K02.9', 'Dental caries, unspecified'], ['K21.9', 'Gastro-oesophageal reflux disease without oesophagitis'], ['K25.9', 'Gastric ulcer'],
    ['K29.70', 'Gastritis, unspecified'], ['K30', 'Functional dyspepsia'], ['K35.80', 'Acute appendicitis'], ['K40.90', 'Inguinal hernia'],
    ['K52.9', 'Non-infective gastroenteritis and colitis'], ['K58.9', 'Irritable bowel syndrome'], ['K59.00', 'Constipation, unspecified'], ['K60.2', 'Anal fissure'],
    ['K74.60', 'Cirrhosis of liver'], ['K76.0', 'Fatty liver (NAFLD)'], ['K80.20', 'Gallstones (cholelithiasis)'], ['L01.00', 'Impetigo'],
    ['L02.91', 'Cutaneous abscess, unspecified'], ['L20.9', 'Atopic dermatitis, unspecified'], ['L23.9', 'Allergic contact dermatitis'], ['L30.9', 'Dermatitis, unspecified'],
    ['L40.9', 'Psoriasis, unspecified'], ['L50.9', 'Urticaria, unspecified'], ['L70.0', 'Acne vulgaris'], ['L80', 'Vitiligo'], ['M10.9', 'Gout, unspecified'],
    ['M17.9', 'Osteoarthritis of knee, unspecified'], ['M06.9', 'Rheumatoid arthritis, unspecified'], ['M25.50', 'Joint pain, unspecified'], ['M54.2', 'Neck pain (cervicalgia)'],
    ['M54.5', 'Low back pain'], ['M54.30', 'Sciatica'], ['M62.830', 'Muscle spasm of back'], ['M75.00', 'Frozen shoulder (adhesive capsulitis)'],
    ['M79.1', 'Myalgia'], ['M81.0', 'Osteoporosis, age-related'], ['N18.9', 'Chronic kidney disease, unspecified'], ['N20.0', 'Kidney stone (calculus of kidney)'],
    ['N39.0', 'Urinary tract infection, site not specified'], ['N40.0', 'Benign prostatic hyperplasia'], ['N76.0', 'Acute vaginitis'], ['N92.6', 'Irregular menstruation'],
    ['N94.6', 'Dysmenorrhoea'], ['O21.0', 'Mild hyperemesis gravidarum'], ['O24.419', 'Gestational diabetes mellitus'], ['R05', 'Cough'],
    ['R06.02', 'Shortness of breath'], ['R07.9', 'Chest pain, unspecified'], ['R10.9', 'Abdominal pain, unspecified'], ['R11.2', 'Nausea with vomiting'],
    ['R19.7', 'Diarrhoea, unspecified'], ['R42', 'Dizziness and giddiness'], ['R50.9', 'Fever, unspecified'], ['R51', 'Headache'],
    ['R53.83', 'Fatigue'], ['R60.0', 'Localized oedema'], ['R63.4', 'Abnormal weight loss'], ['R73.03', 'Prediabetes'], ['S00.93', 'Contusion of head'],
    ['S61.419', 'Laceration of hand'], ['S93.409', 'Ankle sprain'], ['T14.90', 'Injury, unspecified'], ['T63.0', 'Snake bite (toxic effect of snake venom)'],
    ['T78.40', 'Allergy, unspecified'], ['W54', 'Dog bite'], ['Z00.00', 'General adult medical examination'], ['Z00.129', 'Routine child health examination'],
    ['Z23', 'Encounter for immunization'], ['Z34.90', 'Supervision of normal pregnancy'], ['Z30.09', 'Contraceptive counselling'], ['Z71.3', 'Dietary counselling'],
];

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9. ]+/g, ' ');

/** Up to `limit` matches: code prefix first, then title words that start with the query words. */
export const searchIcd10 = (q: string, limit = 15): { code: string; title: string }[] => {
    const query = norm(q).trim();
    if (!query) return [];
    const words = query.split(/\s+/);
    const byCode = ICD10.filter(([c]) => c.toLowerCase().startsWith(query));
    const byTitle = ICD10.filter(([c, t]) => !byCode.some(([x]) => x === c)
        && words.every((w) => norm(t).split(/\s+/).some((tw) => tw.startsWith(w))));
    return [...byCode, ...byTitle].slice(0, limit).map(([code, title]) => ({ code, title }));
};
