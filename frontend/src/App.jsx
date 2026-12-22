import { Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider, ROLE_HOME_PATHS, useAuth } from './context/AuthContext.jsx';
import { ProtectedRoute } from './components/ProtectedRoute.jsx';
import { LoginPage } from './pages/LoginPage.jsx';
import { RoleHomePage } from './pages/RoleHomePage.jsx';
import { WaiterOrderPage } from './pages/WaiterOrderPage.jsx';
import { CashierPage } from './pages/CashierPage.jsx';
import { OrderTakerPage } from './pages/OrderTakerPage.jsx';
import { OwnerDailyReportPage } from './pages/OwnerDailyReportPage.jsx';

function HomeRedirect() {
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
  return <Navigate to={ROLE_HOME_PATHS[user.role] || '/login'} replace />;
}

export default function App() {
  return (
    <AuthProvider>
      <Routes>
        <Route path="/" element={<HomeRedirect />} />
        <Route path="/login" element={<LoginPage />} />
        <Route
          path="/waiter"
          element={
            <ProtectedRoute allowedRoles={['waiter']}>
              <WaiterOrderPage role="waiter" />
            </ProtectedRoute>
          }
        />
        <Route
          path="/delivery"
          element={
            <ProtectedRoute allowedRoles={['delivery']}>
              <WaiterOrderPage role="delivery" />
            </ProtectedRoute>
          }
        />
        <Route
          path="/cashier"
          element={
            <ProtectedRoute allowedRoles={['cashier']}>
              <CashierPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/order-taker"
          element={
            <ProtectedRoute allowedRoles={['order_taker']}>
              <OrderTakerPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/owner"
          element={
            <ProtectedRoute allowedRoles={['owner']}>
              <RoleHomePage role="owner" />
            </ProtectedRoute>
          }
        />
        <Route
          path="/owner/report"
          element={
            <ProtectedRoute allowedRoles={['owner']}>
              <OwnerDailyReportPage />
            </ProtectedRoute>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AuthProvider>
  );
}
