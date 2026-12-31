import './helpers';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasHospitalPermission, HospitalPermission, permissionsForRole } from '../../src/utils/hospitalAccess';

// The spec's access rules, written out per role. If this table and the
// permission map ever disagree, the test fails.
const ROLES = ['owner', 'administrator', 'receptionist', 'doctor', 'accounts'] as const;
const EXPECT: Record<string, Partial<Record<HospitalPermission, readonly (typeof ROLES[number])[]>>> = {
    clinical: {
        clinicalRead: ['owner', 'administrator', 'doctor'],
        clinicalWrite: ['owner', 'administrator', 'doctor'],
        prescriptionWrite: ['owner', 'doctor'],
        prescriptionRead: ['owner', 'administrator', 'doctor'],
    },
    frontDesk: {
        patientDemographics: ['owner', 'administrator', 'receptionist', 'doctor'],
        vitalsWrite: ['owner', 'administrator', 'receptionist', 'doctor'],
        queue: ['owner', 'administrator', 'receptionist', 'doctor'],
        prescriptionDeliver: ['owner', 'administrator', 'receptionist', 'doctor'],
    },
    money: {
        billing: ['owner', 'administrator', 'receptionist', 'accounts'],
        refunds: ['owner', 'administrator', 'accounts'],
        reports: ['owner', 'administrator', 'accounts', 'doctor'],
    },
    admin: {
        clinicSettings: ['owner', 'administrator'],
        auditView: ['owner', 'administrator'],
        dataRequests: ['owner'],
        templates: ['owner', 'administrator', 'doctor'],
        schedules: ['owner', 'administrator', 'doctor'],
    },
};

for (const [group, perms] of Object.entries(EXPECT)) {
    for (const [perm, allowed] of Object.entries(perms)) {
        test(`${group}: ${perm} is allowed exactly for ${allowed!.join(', ')}`, () => {
            for (const role of ROLES) {
                assert.equal(hasHospitalPermission(role, perm as HospitalPermission), allowed!.includes(role), `${role} / ${perm}`);
            }
        });
    }
}

test('receptionist never gets clinical notes', () => {
    const p = permissionsForRole('receptionist');
    assert.ok(!p.includes('clinicalRead'));
    assert.ok(!p.includes('clinicalWrite'));
    assert.ok(!p.includes('prescriptionRead'));
});

test('unknown or missing role gets nothing', () => {
    assert.deepEqual(permissionsForRole(undefined), []);
    assert.deepEqual(permissionsForRole('customer'), []);
    assert.equal(hasHospitalPermission('admin', 'clinicalRead'), false);
});
