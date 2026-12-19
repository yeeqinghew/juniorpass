import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import toast from "react-hot-toast";
import { API_ENDPOINTS, fetchWithAuth } from "../utils/api";
import { useUserContext } from "./UserContext";
import Spinner from "../utils/Spinner";

const SingpassRegistrationComplete = () => {
  const navigate = useNavigate();
  const { reauthenticate } = useUserContext();

  useEffect(() => {
    const completeRegistration = async () => {
      const ticket = new URLSearchParams(window.location.hash.slice(1)).get(
        "ticket",
      );

      if (!ticket) {
        navigate("/register?singpass_error=failed", { replace: true });
        return;
      }

      try {
        const response = await fetchWithAuth(
          API_ENDPOINTS.COMPLETE_SINGPASS_REGISTRATION,
          {
            method: "POST",
            body: JSON.stringify({ ticket }),
          },
        );

        if (!response.ok || !(await reauthenticate({ silent: true }))) {
          throw new Error("Unable to start the new session");
        }

        navigate("/profile", { replace: true });
      } catch (error) {
        console.error("Singpass registration completion failed:", error);
        toast.error("We could not sign you in. Please try again.");
        navigate("/register?singpass_error=failed", { replace: true });
      }
    };

    void completeRegistration();
  }, [navigate, reauthenticate]);

  return <Spinner />;
};

export default SingpassRegistrationComplete;
