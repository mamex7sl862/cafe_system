import { Navigate, Link } from 'react-router-dom';
import { ROLE_HOME_PATHS, ROLE_LABELS, useAuth } from '../context/AuthContext.jsx';

export function ProtectedRoute({ allowedRoles, children }) {
  const { user, loading } = useAuth();

  if (loading) {
    return (
      <div className="screen-center">
        <p className="muted">Loading...</p>
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/login" replace />;
  }

  if (allowedRoles && !allowedRoles.includes(user.role)) {
    const home = ROLE_HOME_PATHS[user.role] || '/login';
    return (
      <div className="screen-center">
        <div className="card error-card">
          <h1>Access Restricted</h1>
          <p className="muted">
            You are signed in as <strong>{user.name}</strong> ({ROLE_LABELS[user.role]}), which
            does not have permission to open this screen.
          </p>
          <Link to={home} className="btn btn-primary">
            Go to my screen
          </Link>
        </div>
      </div>
    );
  }

  return children;
}
