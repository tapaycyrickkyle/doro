import "@fontsource/poppins/400.css";
import "@fontsource/poppins/500.css";
import "@fontsource/poppins/600.css";
import "@fontsource/poppins/700.css";
import ReactDOM from "react-dom/client";
import App from "./App";
import CatAttack from "./CatAttack";
import "./styles.css";

const currentUrl = new URL(window.location.href);
const isCatAttack = currentUrl.searchParams.get("mode") === "cat-attack";

if (isCatAttack) {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <CatAttack />,
  );
} else {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <App />,
  );
}
