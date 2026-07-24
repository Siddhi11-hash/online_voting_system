// auth.js - small helper functions that check who is logged in before
// letting a request reach a route. Kept deliberately simple: the logged-in
// user's id and role are stored right on the session (no separate token system).

function requireStudent(req, res, next) {
  if (req.session.role !== 'student') {
    return res.redirect('/?error=Please log in as a student first');
  }
  next();
}

/** Used on every student page except the reset-password page itself, so a
 *  student with a teacher-assigned password can't skip straight to voting
 *  without first choosing their own password. */
function blockIfPasswordResetPending(req, res, next) {
  if (req.session.mustReset) {
    return res.redirect('/student/reset-password');
  }
  next();
}

function requireTeacher(req, res, next) {
  if (req.session.role !== 'teacher') {
    return res.redirect('/?error=Please log in as a teacher first');
  }
  next();
}

module.exports = { requireStudent, requireTeacher, blockIfPasswordResetPending };
