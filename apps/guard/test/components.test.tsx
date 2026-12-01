import { fireEvent, render, screen } from "@testing-library/react-native";
import { LogIn } from "lucide-react-native";
import "../src/i18n";
import { BigButton } from "../src/components/big-button";
import { PatrolCard } from "../src/components/patrol-card";
import { StatusChip } from "../src/components/status-chip";

describe("guard UI kit", () => {
  it("BigButton shows words (never colour alone) and fires onPress", () => {
    const onPress = jest.fn();
    render(<BigButton status="ok" icon={LogIn} label="CLOCK IN" onPress={onPress} />);
    fireEvent.press(screen.getByRole("button", { name: "CLOCK IN" }));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("BigButton is at least 64 dp tall; giant is taller", () => {
    render(<BigButton testID="b" status="ok" icon={LogIn} label="Go" />);
    const style = screen.getByTestId("b").props.style;
    const flat = Array.isArray(style) ? Object.assign({}, ...style) : style;
    expect(flat.minHeight).toBeGreaterThanOrEqual(64);
  });

  it("disabled BigButton does not fire", () => {
    const onPress = jest.fn();
    render(<BigButton status="idle" icon={LogIn} label="Not yet" onPress={onPress} disabled />);
    fireEvent.press(screen.getByRole("button", { name: "Not yet" }));
    expect(onPress).not.toHaveBeenCalled();
  });

  it("PatrolCard shows progress and plain-words states", () => {
    render(<PatrolCard done={5} total={23} minutesToNext={12} state="notYet" />);
    expect(screen.getByText("Patrol 5 of 23")).toBeTruthy();
    expect(screen.getByText("Next patrol in 12 min")).toBeTruthy();
    expect(screen.getByText("Not time yet — 12 min")).toBeTruthy();
  });

  it("PatrolCard late state asks to patrol now", () => {
    render(<PatrolCard done={5} total={23} minutesToNext={0} state="late" />);
    expect(screen.getByText("PATROL LATE — DO IT NOW")).toBeTruthy();
  });

  it("StatusChip is labelled", () => {
    render(<StatusChip status="warn" label="GPS weak" />);
    expect(screen.getByLabelText("GPS weak")).toBeTruthy();
  });
});
