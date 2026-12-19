import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import toast from "react-hot-toast";
import { API_ENDPOINTS, fetchWithAuth } from "../utils/api";
import { useUserContext } from "./UserContext";
import Spinner from "../utils/Spinner";

const SingpassComplete = () => {
  const navigate = useNavigate();
  const { reauthenticate } = useUserContext();

  useEffect(() => {
    const completeSession = async () => {
      const parameters = new URLSearchParams(window.location.hash.slice(1));
      const ticket = parameters.get("ticket");
      const fallbackPath =
        parameters.get("flow") === "login" ? "/login" : "/register";

      if (!ticket) {
        navigate(`${fallbackPath}?singpass_error=failed`, { replace: true });
        return;
      }

      try {
        const response = await fetchWithAuth(
          API_ENDPOINTS.COMPLETE_SINGPASS_SESSION,
          {
            method: "POST",
            body: JSON.stringify({ ticket }),
          },
        );

        if (!response.ok || !(await reauthenticate({ silent: true }))) {
          throw new Error("Unable to start the Singpass session");
        }

        navigate("/profile", { replace: true });
      } catch (error) {
        console.error("Singpass session completion failed:", error);
        toast.error("We could not sign you in. Please try again.");
        navigate(`${fallbackPath}?singpass_error=failed`, { replace: true });
      }
    };

    void completeSession();
  }, [navigate, reauthenticate]);

  return <Spinner />;
};

export default SingpassComplete;
