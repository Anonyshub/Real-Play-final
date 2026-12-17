'use strict';
// Single source of truth for admin capabilities. The server enforces these on
// every admin route; the UI only hides what the map already denies.
//
// `owner` is the boot account (ADMIN_USERNAME / ADMIN_PASSWORD). There is
// exactly one owner and it can never be demoted, disabled or deleted.

const OWNER = 'owner';
const ADMIN = 'admin';

// Flip these to widen normal-admin rights without touching route code.
const SETTINGS = {
  adminCanEditUserPhone: false,
  adminCanEditUserEmail: false,
  adminCanResetUserPassword: true,
};

const ADMIN_PERMISSIONS = {
  viewDashboard: true,
  manageMatches: true,
  manageGames: true,
  manageBanners: true,
  sendNotifications: true,
  declareResults: true,
  viewPlayers: true,
  blockPlayers: true,
  editUserUsername: true,
  resetUserPassword: SETTINGS.adminCanResetUserPassword,
  editUserPhone: SETTINGS.adminCanEditUserPhone,
  editUserEmail: SETTINGS.adminCanEditUserEmail,
  walletAdjust: false,
  manageWithdrawals: false,
  managePayouts: false,
  viewRefunds: true,
  manageRefunds: false,
  manageAdmins: false,
  viewAudit: false,
  lockAccount: false,
  deleteUsers: false,
  updateSensitiveSettings: false,
};

const OWNER_PERMISSIONS = Object.assign({}, ADMIN_PERMISSIONS, {
  editUserPhone: true,
  editUserEmail: true,
  resetUserPassword: true,
  walletAdjust: true,
  manageWithdrawals: true,
  managePayouts: true,
  viewRefunds: true,
  manageRefunds: true,
  manageAdmins: true,
  viewAudit: true,
  lockAccount: true,
  deleteUsers: true,
  updateSensitiveSettings: true,
});

function permissionsFor(role) {
  return role === OWNER ? OWNER_PERMISSIONS : ADMIN_PERMISSIONS;
}

function isOwner(admin) {
  return !!admin && (admin.role === OWNER || admin.isOwner === true);
}

function can(admin, permission) {
  if (!admin) return false;
  if (isOwner(admin)) return OWNER_PERMISSIONS[permission] === true;
  return ADMIN_PERMISSIONS[permission] === true;
}

// Settings an ordinary admin may change. Everything else is owner-only.
const ADMIN_EDITABLE_SETTINGS = ['announcementText', 'importanceNotice', 'socials', 'defaultMatchRules'];

module.exports = {
  OWNER,
  ADMIN,
  SETTINGS,
  ADMIN_PERMISSIONS,
  OWNER_PERMISSIONS,
  ADMIN_EDITABLE_SETTINGS,
  permissionsFor,
  isOwner,
  can,
};
