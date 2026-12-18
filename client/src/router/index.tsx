import { useState, useCallback, useRef } from "react";
import { Routes, Route, Navigate, useNavigate } from "react-router-dom";
import { useIdleTimer } from "react-idle-timer";
import { Modal, Button, Space, Typography } from "antd";
import { ClockCircleOutlined } from "@ant-design/icons";
import OverallLayout from "../layouts/Layout";
import Profile from "../components/Profile";
import HomePage from "../components/HomePage";
import Classes from "../components/Classes";
import Pricing from "../components/Pricing";
import Login from "../components/Login";
import Register from "../components/Register";
import VerifyOTP from "../components/VerifyOTP";
import { useUserContext } from "../components/UserContext";
import Class from "../components/Classes/Class";
import AuthenticatedRoute from "./AuthenticatedRoute";
import toast from "react-hot-toast";
import ContactUs from "../components/ContactUs";
import CustomerSupport from "../components/CustomerSupport";
import AboutUs from "../components/AboutUs";
import Partner from "../components/Partner";
import PackageTypes from "../components/PackageTypes";
import { fetchWithAuth, API_ENDPOINTS } from "../utils/api";

import "mapbox-gl/dist/mapbox-gl.css";
import "./index.css";
import ForgotPassword from "../components/ForgotPassword";
import ResetPassword from "../components/ResetPassword";
import Notifications from "../components/Notifications";
import NotFound from "../components/NotFound";
import FirstTopupPromotionPrompt from "../components/FirstTopupPromotionPrompt";
import SingpassRegistrationComplete from "../components/SingpassRegistrationComplete";

const { Title, Text } = Typography;

const Routers = () => {
  const navigate = useNavigate();
  const {
    isAuthenticated,
    loading: authLoading,
    setLoading,
    setAuth,
  } = useUserContext();
  const [isTimeoutModalOpen, setIsTimeoutModalOpen] = useState(false);
  const [isRenewingSession, setIsRenewingSession] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const sessionActionLockRef = useRef(false);

  const handleLogout = useCallback(async () => {
    if (sessionActionLockRef.current) return;
    sessionActionLockRef.current = true;
    setIsLoggingOut(true);

    try {
      await fetchWithAuth(API_ENDPOINTS.LOGOUT, {
        method: "POST",
      });
    } catch (error) {
      console.error("Logout error:", error);
    }
    setAuth(false);
    setLoading(false);
    setIsTimeoutModalOpen(false);
    toast.success("You have been logged out due to inactivity");
    navigate("/login");
    setIsLoggingOut(false);
    sessionActionLockRef.current = false;
  }, [navigate, setAuth, setLoading]);

  const handleOnIdle = useCallback(() => {
    if (isAuthenticated) {
      setIsTimeoutModalOpen(true);
    }
  }, [isAuthenticated]);

  const { activate } = useIdleTimer({
    timeout: 720000, // 12 minutes of inactivity
    onIdle: handleOnIdle,
    debounce: 500,
  });

  const handleStayLoggedIn = useCallback(async () => {
    if (sessionActionLockRef.current) return;
    sessionActionLockRef.current = true;
    setIsRenewingSession(true);

    try {
      const response = await fetchWithAuth(API_ENDPOINTS.REFRESH_SESSION, {
        method: "POST",
      });

      if (!response.ok) {
        setAuth(false);
        setLoading(false);
        setIsTimeoutModalOpen(false);
        toast.error("Your session has expired. Please log in again.");
        navigate("/login");
        return;
      }

      setIsTimeoutModalOpen(false);
      activate?.();
      toast.success("Your session has been renewed");
    } catch (error) {
      console.error("Session renewal error:", error);
      setAuth(false);
      setLoading(false);
      setIsTimeoutModalOpen(false);
      toast.error("Unable to renew your session. Please log in again.");
      navigate("/login");
    } finally {
      sessionActionLockRef.current = false;
      setIsRenewingSession(false);
    }
  }, [activate, navigate, setAuth, setLoading]);

  return (
    <div className="App">
      {/* Session Timeout Modal */}
      <Modal
        open={isTimeoutModalOpen}
        onCancel={handleStayLoggedIn}
        footer={null}
        centered
        closable={false}
        maskClosable={false}
        width={420}
        className="session-timeout-modal"
      >
        <div className="session-timeout-content">
          <div className="session-timeout-icon">
            <ClockCircleOutlined />
          </div>

          <Title level={3} className="session-timeout-title">
            Session Timeout
          </Title>
          <Text className="session-timeout-text">
            You've been inactive for a while. Would you like to stay logged in?
          </Text>

          <Space
            direction="vertical"
            size={12}
            className="session-timeout-actions"
          >
            <Button
              type="primary"
              size="large"
              block
              onClick={handleStayLoggedIn}
              loading={isRenewingSession}
              disabled={isRenewingSession || isLoggingOut}
              className="session-timeout-btn session-timeout-btn-primary"
            >
              Stay Logged In
            </Button>
            <Button
              size="large"
              block
              onClick={handleLogout}
              loading={isLoggingOut}
              disabled={isRenewingSession || isLoggingOut}
              className="session-timeout-btn"
            >
              Logout
            </Button>
          </Space>
        </div>
      </Modal>

      <FirstTopupPromotionPrompt />

      <Routes>
        <Route path="/" element={<HomePage />} />

        <Route element={<OverallLayout />}>
          <Route path="/classes" element={<Classes />} />
          <Route path="/class/:classId" element={<Class />} />
          <Route path="/partner/:partnerId" element={<Partner />} />
          <Route path="/package-types" element={<PackageTypes />} />
          <Route path="/pricing" element={<Pricing />} />
          <Route path="/about-us" element={<AboutUs />} />
          <Route path="/partner-contact" element={<ContactUs />} />
          <Route path="/contact-us" element={<CustomerSupport />} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route
            path="/login"
            element={
              authLoading ? null : !isAuthenticated ? (
                <Login />
              ) : (
                <Navigate replace to="/profile" state={"account"} />
              )
            }
          ></Route>
          <Route
            path="/register"
            element={
              authLoading ? null : !isAuthenticated ? (
                <Register />
              ) : (
                <Navigate replace to="/profile" state={"account"} />
              )
            }
          ></Route>
          <Route path="/verify-otp" element={<VerifyOTP />} />
          <Route
            path="/auth/singpass/complete"
            element={<SingpassRegistrationComplete />}
          />

          <Route element={<AuthenticatedRoute />}>
            <Route path="/profile" element={<Profile />} />
            <Route path="/notifications" element={<Notifications />} />
          </Route>
        </Route>
        <Route path="*" element={<NotFound />} />
      </Routes>
    </div>
  );
};

export default Routers;
