// A short, non-sensitive name for an error, for logs and the health report. Error messages can carry hosts, users or
// database URLs, so they are not reported.
const errorName = function (err) {
  return err.code || err.name || "Error";
};

exports.errorName = errorName;
