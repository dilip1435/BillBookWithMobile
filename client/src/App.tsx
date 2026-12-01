import { Navigate, Route, Routes } from 'react-router-dom';
import { RequireAuth } from './auth.tsx';
import Layout from './components/Layout.tsx';
import Login from './pages/Login.tsx';
import ChangePassword from './pages/ChangePassword.tsx';
import Documents from './pages/Documents.tsx';
import DocumentEditor from './pages/DocumentEditor.tsx';
import DocumentView from './pages/DocumentView.tsx';
import Clients from './pages/Clients.tsx';
import Products from './pages/Products.tsx';
import CompanyPage from './pages/Company.tsx';
import Backups from './pages/Backups.tsx';
import Dashboard from './pages/Dashboard.tsx';
import Account from './pages/Account.tsx';
import ForgotPassword from './pages/ForgotPassword.tsx';

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/forgot" element={<ForgotPassword />} />
      <Route path="/change-password" element={<RequireAuth><ChangePassword /></RequireAuth>} />
      <Route element={<RequireAuth><Layout /></RequireAuth>}>
        <Route index element={<Dashboard />} />
        <Route path="quotations" element={<Documents type="QUOTATION" />} />
        <Route path="invoices" element={<Documents type="TAX_INVOICE" />} />
        <Route path="quotations/new" element={<DocumentEditor type="QUOTATION" />} />
        <Route path="invoices/new" element={<DocumentEditor type="TAX_INVOICE" />} />
        <Route path="documents/:id" element={<DocumentView />} />
        <Route path="documents/:id/edit" element={<DocumentEditor />} />
        <Route path="clients" element={<Clients />} />
        <Route path="products" element={<Products />} />
        <Route path="company" element={<CompanyPage />} />
        <Route path="backups" element={<Backups />} />
        <Route path="account" element={<Account />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
