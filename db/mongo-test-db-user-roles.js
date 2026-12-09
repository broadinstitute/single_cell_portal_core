// This script will assign the necessary roles to the single_cell user for the additional schemas
// needed for parallel testing.  It should be run after the single_cell user has been created and the initial roles have been assigned.
var roles = [];
for (var i = 0; i < 8; i++) {
  var d = "single_cell_portal_test-" + i;
  roles.push({ role: "readWrite", db: d });
  roles.push({ role: "dbAdmin",   db: d });
}
db.grantRolesToUser("single_cell", roles);
